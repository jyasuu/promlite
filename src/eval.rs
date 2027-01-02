use crate::tsdb::{is_stale, Db, Labels, Series};
use anyhow::{anyhow, bail, Result};
use promql_parser::parser::{self, Expr, LabelModifier, VectorMatchCardinality as Card, VectorSelector, Offset};
use promql_parser::label::{MatchOp, Matcher};
use regex::Regex;
use std::collections::{BTreeMap, HashMap};

const LOOKBACK: i64 = 300_000;

pub type Vector = Vec<(Labels, f64)>;
pub enum Val { Scalar(f64), Vector(Vector), Str(String) }

enum Test { Eq(String), Ne(String), Re(Regex), Nre(Regex) }

/// A compiled set of label matchers.
pub struct Sel { name: Option<String>, tests: Vec<(String, Test)> }

impl Sel {
    pub fn new(vs: &VectorSelector) -> Result<Self> {
        if !vs.matchers.or_matchers.is_empty() { bail!("`or` matchers are unsupported"); }
        if vs.at.is_some() { bail!("@ modifier is unsupported"); }
        let anchored = |v: &str| Regex::new(&format!("^(?:{v})$"));
        let mut name = vs.name.clone();
        let mut tests = Vec::new();
        for Matcher { op, name: n, value } in &vs.matchers.matchers {
            let t = match op {
                MatchOp::Equal => { if n == "__name__" { name = Some(value.clone()); } Test::Eq(value.clone()) }
                MatchOp::NotEqual => Test::Ne(value.clone()),
                MatchOp::Re(_) => Test::Re(anchored(value)?),
                MatchOp::NotRe(_) => Test::Nre(anchored(value)?),
            };
            tests.push((n.clone(), t));
        }
        Ok(Sel { name, tests })
    }

    fn matches(&self, l: &Labels) -> bool {
        self.tests.iter().all(|(n, t)| {
            let v = l.get(n).map(String::as_str).unwrap_or("");
            match t { Test::Eq(x) => v == x, Test::Ne(x) => v != x, Test::Re(r) => r.is_match(v), Test::Nre(r) => !r.is_match(v) }
        })
    }

    pub fn select<'a>(&'a self, db: &'a Db) -> Box<dyn Iterator<Item = &'a Series> + 'a> {
        match &self.name {
            Some(n) => Box::new(db.metrics.get(n).into_iter().flat_map(|m| m.values()).filter(|s| self.matches(&s.labels))),
            None => Box::new(db.series().filter(|s| self.matches(&s.labels))),
        }
    }
}

fn shift(vs: &VectorSelector, t: i64) -> i64 {
    match &vs.offset {
        Some(Offset::Pos(d)) => t - d.as_millis() as i64,
        Some(Offset::Neg(d)) => t + d.as_millis() as i64,
        None => t,
    }
}

fn drop_name(mut l: Labels) -> Labels { l.remove("__name__"); l }

/// Samples in the left-open window (t - range, t].
fn window(s: &Series, t: i64, range: i64) -> Vec<(i64, f64)> {
    let a = s.samples.partition_point(|x| x.0 <= t - range);
    let b = s.samples.partition_point(|x| x.0 <= t);
    s.samples.range(a..b).copied().filter(|x| !is_stale(x.1)).collect()
}

/// rate / increase / delta with Prometheus' boundary extrapolation.
fn extrapolate(w: &[(i64, f64)], t: i64, range: i64, counter: bool, per_sec: bool) -> Option<f64> {
    if w.len() < 2 { return None; }
    let (first, last) = (w[0], w[w.len() - 1]);
    let mut delta = last.1 - first.1;
    if counter { delta += w.windows(2).filter(|p| p[1].1 < p[0].1).map(|p| p[0].1).sum::<f64>(); }
    let sampled = (last.0 - first.0) as f64;
    let avg = sampled / (w.len() - 1) as f64;
    let mut to_start = (first.0 - (t - range)) as f64;
    let mut to_end = (t - last.0) as f64;
    if to_start >= avg * 1.1 { to_start = avg / 2.0; }
    if to_end >= avg * 1.1 { to_end = avg / 2.0; }
    if counter && delta > 0.0 && first.1 >= 0.0 { to_start = to_start.min(sampled * first.1 / delta); }
    let v = delta * (sampled + to_start + to_end) / sampled;
    Some(if per_sec { v / (range as f64 / 1000.0) } else { v })
}

fn range_fn(name: &str, w: &[(i64, f64)], t: i64, range: i64) -> Option<f64> {
    if w.is_empty() { return None; }
    let vals = w.iter().map(|x| x.1);
    match name {
        "rate" => extrapolate(w, t, range, true, true),
        "increase" => extrapolate(w, t, range, true, false),
        "delta" => extrapolate(w, t, range, false, false),
        "irate" => {
            let [.., a, b] = w else { return None };
            let d = if b.1 < a.1 { b.1 } else { b.1 - a.1 };
            Some(d / ((b.0 - a.0) as f64 / 1000.0))
        }
        "avg_over_time" => Some(vals.sum::<f64>() / w.len() as f64),
        "sum_over_time" => Some(vals.sum()),
        "max_over_time" => Some(vals.fold(f64::MIN, f64::max)),
        "min_over_time" => Some(vals.fold(f64::MAX, f64::min)),
        "count_over_time" => Some(w.len() as f64),
        _ => None,
    }
}

pub fn parse(q: &str) -> Result<Expr> { parser::parse(q).map_err(|e| anyhow!(e)) }

const RANGE_FNS: &[&str] = &["rate", "irate", "increase", "delta", "avg_over_time", "sum_over_time", "max_over_time", "min_over_time", "count_over_time"];
const FNS: &[&str] = &["time", "vector", "scalar", "abs", "ceil", "floor", "round", "clamp_min", "clamp_max", "histogram_quantile", "label_replace", "label_join", "sort", "sort_desc", "sort_by_label", "sort_by_label_desc"];
const AGGS: &[&str] = &["sum", "avg", "min", "max", "count", "topk", "bottomk"];
const OPS: &[&str] = &["+", "-", "*", "/", "%", "^", "==", "!=", ">", "<", ">=", "<=", "and", "or", "unless"];

/// Reject unsupported constructs without needing any data.
pub fn validate(e: &Expr) -> Result<()> {
    match e {
        Expr::NumberLiteral(_) | Expr::StringLiteral(_) => {}
        Expr::Paren(p) => validate(&p.expr)?,
        Expr::Unary(u) => validate(&u.expr)?,
        Expr::VectorSelector(vs) => { Sel::new(vs)?; }
        Expr::Aggregate(a) => {
            let op = a.op.to_string();
            if !AGGS.contains(&op.as_str()) { bail!("unsupported aggregation {op}"); }
            validate(&a.expr)?;
            if let Some(p) = &a.param { validate(p)?; }
        }
        Expr::Binary(b) => {
            let op = b.op.to_string();
            if !OPS.contains(&op.as_str()) { bail!("unsupported operator {op}"); }
            validate(&b.lhs)?;
            validate(&b.rhs)?;
        }
        Expr::Call(c) => {
            let name = c.func.name;
            if RANGE_FNS.contains(&name) {
                match c.args.args.first().map(|a| a.as_ref()) {
                    Some(Expr::MatrixSelector(m)) => { Sel::new(&m.vs)?; }
                    _ => bail!("{name} needs a range selector"),
                }
            } else if FNS.contains(&name) {
                for a in &c.args.args { validate(a)?; }
            } else {
                bail!("unsupported function {name}");
            }
        }
        _ => bail!("unsupported expression: subquery or bare range selector"),
    }
    Ok(())
}

pub fn eval(db: &Db, e: &Expr, t: i64) -> Result<Val> {
    Ok(match e {
        Expr::NumberLiteral(n) => Val::Scalar(n.val),
        Expr::StringLiteral(s) => Val::Str(s.val.clone()),
        Expr::Paren(p) => eval(db, &p.expr, t)?,
        Expr::Unary(u) => match eval(db, &u.expr, t)? {
            Val::Scalar(v) => Val::Scalar(-v),
            Val::Vector(v) => Val::Vector(v.into_iter().map(|(l, x)| (drop_name(l), -x)).collect()),
            s => s,
        },
        Expr::VectorSelector(vs) => {
            let sel = Sel::new(vs)?;
            let at = shift(vs, t);
            Val::Vector(sel.select(db).filter_map(|s| {
                let i = s.samples.partition_point(|x| x.0 <= at);
                let &(ts, v) = s.samples.get(i.checked_sub(1)?)?;
                (ts > at - LOOKBACK && !is_stale(v)).then(|| ((*s.labels).clone(), v))
            }).collect())
        }
        Expr::Call(c) => call(db, c, t)?,
        Expr::Aggregate(a) => aggregate(db, a, t)?,
        Expr::Binary(b) => binary(db, b, t)?,
        _ => bail!("unsupported expression: subquery or bare range selector"),
    })
}

fn vector(db: &Db, e: &Expr, t: i64) -> Result<Vector> {
    match eval(db, e, t)? { Val::Vector(v) => Ok(v), _ => bail!("expected instant vector") }
}
fn scalar(db: &Db, e: &Expr, t: i64) -> Result<f64> {
    match eval(db, e, t)? { Val::Scalar(v) => Ok(v), _ => bail!("expected scalar") }
}

fn call(db: &Db, c: &parser::Call, t: i64) -> Result<Val> {
    let name = c.func.name;
    let args = &c.args.args;
    let arg = |i: usize| args.get(i).ok_or_else(|| anyhow!("{name}: missing argument"));
    let map = |f: &dyn Fn(f64) -> f64| -> Result<Val> {
        Ok(Val::Vector(vector(db, arg(0)?, t)?.into_iter().map(|(l, v)| (drop_name(l), f(v))).collect()))
    };
    match name {
        "rate" | "irate" | "increase" | "delta" | "avg_over_time" | "sum_over_time" | "max_over_time"
        | "min_over_time" | "count_over_time" => {
            let Expr::MatrixSelector(m) = arg(0)?.as_ref() else { bail!("{name} needs a range selector") };
            let (sel, at, range) = (Sel::new(&m.vs)?, shift(&m.vs, t), m.range.as_millis() as i64);
            Ok(Val::Vector(sel.select(db).filter_map(|s| {
                range_fn(name, &window(s, at, range), at, range).map(|v| (drop_name((*s.labels).clone()), v))
            }).collect()))
        }
        "time" => Ok(Val::Scalar(t as f64 / 1000.0)),
        "vector" => Ok(Val::Vector(vec![(Labels::new(), scalar(db, arg(0)?, t)?)])),
        "scalar" => {
            let v = vector(db, arg(0)?, t)?;
            Ok(Val::Scalar(if v.len() == 1 { v[0].1 } else { f64::NAN }))
        }
        "abs" => map(&f64::abs),
        "ceil" => map(&f64::ceil),
        "floor" => map(&f64::floor),
        "round" => map(&f64::round),
        "clamp_min" => { let m = scalar(db, arg(1)?, t)?; map(&|v| v.max(m)) }
        "clamp_max" => { let m = scalar(db, arg(1)?, t)?; map(&|v| v.min(m)) }
        "sort" | "sort_desc" => {
            let mut v = vector(db, arg(0)?, t)?;
            v.sort_by(|a, b| a.1.total_cmp(&b.1));
            if name == "sort_desc" { v.reverse(); }
            Ok(Val::Vector(v))
        }
        "sort_by_label" | "sort_by_label_desc" => {
            let labels: Vec<String> = (1..args.len()).map(|i| match eval(db, arg(i)?, t)? {
                Val::Str(s) => Ok(s), _ => bail!("{name}: expected string label"),
            }).collect::<Result<_>>()?;
            let mut v = vector(db, arg(0)?, t)?;
            v.sort_by(|a, b| labels.iter().map(|l| a.0.get(l).cmp(&b.0.get(l)))
                .find(|o| *o != std::cmp::Ordering::Equal).unwrap_or(std::cmp::Ordering::Equal));
            if name == "sort_by_label_desc" { v.reverse(); }
            Ok(Val::Vector(v))
        }
        "histogram_quantile" => {
            let q = scalar(db, arg(0)?, t)?;
            Ok(Val::Vector(histogram_quantile(q, vector(db, arg(1)?, t)?)))
        }
        "label_replace" | "label_join" => {
            let text = |i: usize| -> Result<String> {
                match eval(db, arg(i)?, t)? { Val::Str(s) => Ok(s), _ => bail!("{name}: expected string") }
            };
            let mut v = vector(db, arg(0)?, t)?;
            let dst = text(1)?;
            let set = |l: &mut Labels, value: String| {
                if value.is_empty() { l.remove(&dst); } else { l.insert(dst.clone(), value); }
            };
            if name == "label_replace" {
                let (repl, src, re) = (text(2)?, text(3)?, Regex::new(&format!("^(?s:{})$", text(4)?))?);
                for (l, _) in &mut v {
                    let value = l.get(&src).cloned().unwrap_or_default();
                    if let Some(c) = re.captures(&value) {
                        let mut out = String::new();
                        c.expand(&repl, &mut out);
                        set(l, out);
                    }
                }
            } else {
                let sep = text(2)?;
                let sources = (3..args.len()).map(text).collect::<Result<Vec<_>>>()?;
                for (l, _) in &mut v {
                    let value = sources.iter().map(|s| l.get(s).map(String::as_str).unwrap_or("")).collect::<Vec<_>>().join(&sep);
                    set(l, value);
                }
            }
            Ok(Val::Vector(v))
        }
        _ => bail!("unsupported function {name}"),
    }
}

/// Classic (le-bucketed) histogram quantile with linear interpolation.
fn histogram_quantile(q: f64, v: Vector) -> Vector {
    let mut groups: BTreeMap<Labels, Vec<(f64, f64)>> = BTreeMap::new();
    for (mut l, count) in v {
        let Some(le) = l.remove("le").and_then(|x| x.parse::<f64>().ok()) else { continue };
        groups.entry(drop_name(l)).or_default().push((le, count));
    }
    groups.into_iter().map(|(l, mut b)| {
        b.sort_by(|a, c| a.0.total_cmp(&c.0));
        for i in 1..b.len() { b[i].1 = b[i].1.max(b[i - 1].1); }
        (l, bucket_quantile(q, &b))
    }).collect()
}

fn bucket_quantile(q: f64, b: &[(f64, f64)]) -> f64 {
    if q < 0.0 { return f64::NEG_INFINITY; }
    if q > 1.0 { return f64::INFINITY; }
    let Some(&(top, total)) = b.last() else { return f64::NAN };
    if q.is_nan() || top != f64::INFINITY || b.len() < 2 || total == 0.0 { return f64::NAN; }
    let rank = q * total;
    let i = b[..b.len() - 1].iter().position(|x| x.1 >= rank && x.1 > 0.0).unwrap_or(b.len() - 1);
    if i == b.len() - 1 { return b[b.len() - 2].0; }
    if i == 0 && b[0].0 <= 0.0 { return b[0].0; }
    let (lower, below) = if i == 0 { (0.0, 0.0) } else { b[i - 1] };
    lower + (b[i].0 - lower) * (rank - below) / (b[i].1 - below)
}

/// Reduce a label set to the matching / grouping key.
fn key(l: &Labels, m: Option<&LabelModifier>, none_keeps_all: bool) -> Labels {
    let mut k = l.clone();
    match m {
        Some(LabelModifier::Include(ls)) => k.retain(|n, _| ls.labels.iter().any(|x| x == n)),
        Some(LabelModifier::Exclude(ls)) => k.retain(|n, _| n != "__name__" && !ls.labels.iter().any(|x| x == n)),
        None if none_keeps_all => { k.remove("__name__"); }
        None => k.clear(),
    }
    k
}

fn aggregate(db: &Db, a: &parser::AggregateExpr, t: i64) -> Result<Val> {
    let op = a.op.to_string();
    let mut groups: BTreeMap<Labels, Vector> = BTreeMap::new();
    for (l, v) in vector(db, &a.expr, t)? {
        groups.entry(key(&l, a.modifier.as_ref(), false)).or_default().push((l, v));
    }
    let mut out = Vec::new();
    for (k, mut g) in groups {
        let vals = g.iter().map(|x| x.1);
        let v = match op.as_str() {
            "sum" => vals.sum(),
            "avg" => vals.sum::<f64>() / g.len() as f64,
            "min" => vals.fold(f64::NAN, f64::min),
            "max" => vals.fold(f64::NAN, f64::max),
            "count" => g.len() as f64,
            "topk" | "bottomk" => {
                let n = scalar(db, a.param.as_ref().ok_or_else(|| anyhow!("missing k"))?, t)? as usize;
                g.sort_by(|x, y| if op == "topk" { y.1.total_cmp(&x.1) } else { x.1.total_cmp(&y.1) });
                out.extend(g.into_iter().take(n));
                continue;
            }
            _ => bail!("unsupported aggregation {op}"),
        };
        out.push((k, v));
    }
    Ok(Val::Vector(out))
}

fn apply(op: &str, a: f64, b: f64) -> Result<(f64, bool)> {
    Ok(match op {
        "+" => (a + b, true), "-" => (a - b, true), "*" => (a * b, true), "/" => (a / b, true),
        "%" => (a % b, true), "^" => (a.powf(b), true),
        "==" => (a, a == b), "!=" => (a, a != b), ">" => (a, a > b), "<" => (a, a < b),
        ">=" => (a, a >= b), "<=" => (a, a <= b),
        _ => bail!("unsupported operator {op}"),
    })
}

fn binary(db: &Db, b: &parser::BinaryExpr, t: i64) -> Result<Val> {
    let op = b.op.to_string();
    let md = b.modifier.as_ref();
    let is_bool = md.is_some_and(|m| m.return_bool);
    let cmp = matches!(op.as_str(), "==" | "!=" | ">" | "<" | ">=" | "<=");
    let matching = md.and_then(|m| m.matching.as_ref());
    let sig = |l: &Labels| key(l, matching, true);
    // value of one output element, or None when a filtering comparison fails
    let out = |x: f64, y: f64, keep: f64| -> Result<Option<f64>> {
        let (v, ok) = apply(&op, x, y)?;
        Ok(if !cmp { Some(v) } else if is_bool { Some(ok as u8 as f64) } else { ok.then_some(keep) })
    };
    let finish = |l: Labels| if cmp && !is_bool { l } else { drop_name(l) };
    Ok(match (eval(db, &b.lhs, t)?, eval(db, &b.rhs, t)?) {
        (Val::Scalar(x), Val::Scalar(y)) => Val::Scalar(out(x, y, x)?.unwrap_or(f64::NAN)),
        (Val::Vector(v), Val::Scalar(y)) => {
            let mut r = Vec::new();
            for (l, x) in v { if let Some(z) = out(x, y, x)? { r.push((finish(l), z)); } }
            Val::Vector(r)
        }
        (Val::Scalar(x), Val::Vector(v)) => {
            let mut r = Vec::new();
            for (l, y) in v { if let Some(z) = out(x, y, y)? { r.push((finish(l), z)); } }
            Val::Vector(r)
        }
        (Val::Vector(mut l), Val::Vector(mut r)) => {
            if matches!(op.as_str(), "and" | "or" | "unless") {
                let right: std::collections::HashSet<Labels> = r.iter().map(|x| sig(&x.0)).collect();
                if op == "or" {
                    let left: std::collections::HashSet<Labels> = l.iter().map(|x| sig(&x.0)).collect();
                    l.extend(r.into_iter().filter(|x| !left.contains(&sig(&x.0))));
                } else {
                    l.retain(|x| right.contains(&sig(&x.0)) == (op == "and"));
                }
                return Ok(Val::Vector(l));
            }
            let (swap, include) = match md.map(|m| &m.card) {
                Some(Card::ManyToOne(x)) => (false, Some(x.labels.clone())),
                Some(Card::OneToMany(x)) => (true, Some(x.labels.clone())),
                _ => (false, None),
            };
            if swap { std::mem::swap(&mut l, &mut r); }
            let mut one = HashMap::new();
            for (labels, v) in r {
                if one.insert(sig(&labels), (labels, v)).is_some() { bail!("many-to-many matching: duplicate series on \"one\" side"); }
            }
            let mut res: Vector = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for (labels, x) in l {
                let k = sig(&labels);
                let Some((other, y)) = one.get(&k) else { continue };
                let (a, c) = if swap { (*y, x) } else { (x, *y) };
                let Some(v) = out(a, c, a)? else { continue };
                let mut ml = match &include {
                    None => if matching.is_some() { k } else { finish(labels) },
                    Some(inc) => {
                        let mut ml = finish(labels);
                        for n in inc { match other.get(n) { Some(v) => { ml.insert(n.clone(), v.clone()); } None => { ml.remove(n); } } }
                        ml
                    }
                };
                if !cmp || is_bool { ml.remove("__name__"); }
                if !seen.insert(ml.clone()) { bail!("multiple matches: use group_left/group_right"); }
                res.push((ml, v));
            }
            Val::Vector(res)
        }
        _ => bail!("invalid binary operands"),
    })
}
