use super::*;
use std::fs;

#[test]
fn only_one_host_can_write_the_same_task() {
    let temp = std::env::temp_dir().join(format!("bp-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&temp).unwrap();
    let seed = temp.join("seed.bp");
    fs::write(&seed, "").unwrap();
    assert!(Store::open(&seed, "../bad", true, true).is_err());
    let held = Store::open(&seed, "first", true, true).unwrap().unwrap();
    assert!(Store::open(&seed, "first", false, true).is_err());
    let reader = Store::open(&seed, "first", false, false).unwrap().unwrap();
    assert!(reader.writer_active().unwrap());
    assert!(Store::open(&seed, "second", true, true).unwrap().is_some());
    drop(held);
    assert!(!reader.writer_active().unwrap());
    assert!(Store::open(&seed, "first", false, true).unwrap().is_some());
    fs::remove_dir_all(temp).unwrap();
}

#[test]
fn evolution_requires_meaningful_frozen_cases() {
    let case = json!({"name":"a","inputs":{"context":{"messages":[]}},"expect":{"outputsContain":{"answer":"ok"}}});
    for cases in [
        json!([]),
        json!([case, case]),
        json!([{"name":"a","expect":{"ok":true}}]),
        json!([{"name":"a","expect":{"outputs":{}}}]),
        json!([{"name":"a","expect":{"outputs":{"x":1},"maxFailures":1}}]),
    ] {
        assert!(serde_json::from_value::<Suite>(json!({"cases":cases}))
            .unwrap()
            .validate()
            .is_err());
    }
    let mut suite = serde_json::from_value::<Suite>(json!({"cases":[case]})).unwrap();
    suite.validate().unwrap();
    let original = suite.digest();
    suite.cases[0].inputs["context"]["messages"] = json!([{"role":"user","content":"other"}]);
    assert_ne!(suite.digest(), original);
    assert!(serde_json::from_value::<Action>(
        json!({"action":"step","researcher":"r0","suite":suite})
    )
    .is_err());
}

#[cfg(unix)]
#[test]
fn reject_linked_history_directory() {
    let dir = Scratch::create().unwrap();
    let seed = dir.0.join("seed.bp");
    fs::write(&seed, "").unwrap();
    let link = dir.0.join(".bps");
    std::os::unix::fs::symlink(&dir.0, &link).unwrap();
    assert!(Store::open(&seed, "task", true, true).is_err());
    fs::remove_file(link).unwrap();
    fs::remove_file(seed).unwrap();
}
