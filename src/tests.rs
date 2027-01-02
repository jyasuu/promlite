use crate::{eval::{self, Val}, scrape::parse_line, tsdb::{Db, Labels}};

fn db() -> Db {
    let mut db = Db::default();
    for i in 0..=8i64 {
        for (line, v) in [(r#"c{cpu="0",mode="idle"} 0"#, i as f64 * 15.0), (r#"c{cpu="1",mode="idle"} 0"#, i as f64 * 30.0)] {
            db.append(parse_line(line).unwrap().0, i * 15_000, v);
        }
    }
    db.append(parse_line(r#"info{cpu="0",name="a"} 1"#).unwrap().0, 120_000, 1.0);
    db
}

fn q(s: &str) -> Vec<(Labels, f64)> {
    match eval::eval(&db(), &eval::parse(s).unwrap(), 120_000).unwrap() { Val::Vector(v) => v, _ => panic!("not a vector") }
}

#[test]
fn exposition_escapes() {
    let (l, v) = parse_line(r#"m{a="x\"y}, z",b="1"} 2.5e3 123"#).unwrap();
    assert_eq!((l["a"].as_str(), v), ("x\"y}, z", 2500.0));
}

#[test]
fn rate_and_aggregate() {
    let r = q("sum by (mode) (rate(c[1m]))");
    assert_eq!(r.len(), 1);
    assert!((r[0].1 - 3.0).abs() < 1e-9);
    assert_eq!(q("irate(c{cpu=~\"1\"}[1m])")[0].1, 2.0);
}

#[test]
fn group_left_copies_labels() {
    let r = q("c * on (cpu) group_left (name) info");
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].0["name"], "a");
}

#[test]
fn filters_and_offset() {
    assert_eq!(q("c > 200").len(), 1);
    assert_eq!(q("c offset 1m")[0].1.rem_euclid(15.0), 0.0);
    assert!(eval::eval(&db(), &eval::parse("deriv(c[1m])").unwrap(), 0).is_err());
}

#[test]
fn validate_without_data() {
    for bad in ["quantile(0.9, c)", "stddev(c)", "count_values(\"v\", c)", "c atan2 c", "deriv(c[1m])"] {
        assert!(eval::validate(&eval::parse(bad).unwrap()).is_err(), "{bad}");
    }
    assert!(eval::validate(&eval::parse("topk(1, sum by (cpu) (rate(c[1m])))").unwrap()).is_ok());
}

#[test]
fn series_limit() {
    let mut db = Db { max_series: 1, ..Default::default() };
    for (i, line) in ["a 1", "b 1"].iter().enumerate() {
        db.append(parse_line(line).unwrap().0, i as i64, 1.0);
    }
    assert_eq!((db.series_count, db.rejected), (1, 1));
    db.append(parse_line("a 1").unwrap().0, 5, 2.0);
    db.append_unlimited(parse_line("up 1").unwrap().0, 5, 1.0);
    assert_eq!(db.series_count, 2);
    db.trim(100);
    assert_eq!(db.series_count, 0);
}

#[test]
fn quantile_and_labels() {
    let mut db = Db::default();
    for (le, n) in [("0.1", 10), ("0.5", 90), ("+Inf", 100)] {
        db.append(parse_line(&format!("h_bucket{{le=\"{le}\",a=\"x\"}} {n}")).unwrap().0, 1000, n as f64);
    }
    let run = |s: &str| match eval::eval(&db, &eval::parse(s).unwrap(), 1000).unwrap() { Val::Vector(v) => v, _ => panic!() };
    assert!((run("histogram_quantile(0.5, h_bucket)")[0].1 - 0.3).abs() < 1e-9);
    assert_eq!(run("histogram_quantile(0.99, h_bucket)")[0].1, 0.5);
    assert_eq!(run(r#"label_replace(h_bucket{le="0.1"}, "b", "p/$1", "a", "(.*)")"#)[0].0["b"], "p/x");
    assert_eq!(run(r#"label_join(h_bucket{le="0.1"}, "j", "-", "a", "le")"#)[0].0["j"], "x-0.1");
}

#[test]
fn sort_functions() {
    let run = |s: &str| q(s).into_iter().map(|(l, x)| (l.get("cpu").cloned().unwrap_or_default(), x)).collect::<Vec<_>>();
    assert_eq!(run("sort(c)"), vec![("0".into(), 120.0), ("1".into(), 240.0)]);
    assert_eq!(run("sort_desc(c)"), vec![("1".into(), 240.0), ("0".into(), 120.0)]);
    assert_eq!(run("sort_by_label_desc(c, \"cpu\")")[0].0, "1");
}
