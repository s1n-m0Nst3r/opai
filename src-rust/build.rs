use std::{env, fs, path::Path};

fn assets(root: &Path, dir: &Path, map: &mut String) {
    for entry in fs::read_dir(dir).expect("先执行 npm run build:ui 生成界面") {
        let path = entry.unwrap().path();
        if path.is_dir() {
            assets(root, &path, map);
            continue;
        }
        let mime = match path.extension().and_then(|s| s.to_str()) {
            Some("html") => "text/html; charset=utf-8",
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("woff2") => "font/woff2",
            _ => continue,
        };
        let name = format!(
            "/{}",
            path.strip_prefix(root)
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/")
        );
        let file = format!("/../out/ui{name}");
        map.push_str(&format!("{name:?} => Some(({mime:?}, include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), {file:?})))),\n"));
    }
}

fn main() {
    let ui = Path::new("../out/ui");
    println!("cargo:rerun-if-changed=../out/ui");
    let mut map = String::from("match path {\n");
    assets(ui, ui, &mut map);
    map.push_str("_=>None,\n}");
    fs::write(
        Path::new(&env::var_os("OUT_DIR").unwrap()).join("assets.rs"),
        map,
    )
    .unwrap();
}
