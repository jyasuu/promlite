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
