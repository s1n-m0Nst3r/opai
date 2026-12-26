use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};

const UUID_SCRIPT: &str = include_str!("../../windows/machine-uuid.ps1");
const DPAPI: &str = include_str!("../../windows/credential-dpapi.ps1");

pub(super) fn hardware() -> Value {
    let id = crate::powershell(UUID_SCRIPT, &json!({"action":"uuid"}))
        .ok()
        .and_then(|v| Uuid::parse_str(text(&v["uuid"]).trim()).ok())
        .map(|id| id.to_string().to_uppercase());
    match id.as_deref() {
        None
        | Some(
            "00000000-0000-0000-0000-000000000000"
            | "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"
            | "03000200-0400-0500-0006-000700080009",
        ) => json!({"status":"unavailable","reason":"无法读取有效的硬件标识。"}),
        Some(id) => json!({"status":"ok","digestVersion":1,
            "digest":hex::encode(Sha256::digest(format!("opai.uuid.v1|{id}").as_bytes()))}),
    }
}

fn dpapi(action: &str, data: &str) -> Result<String> {
    ensure!(data.len() <= CHUNK, "备份凭据超出限制。");
    let response = crate::powershell(
        DPAPI,
        &json!({"action":action,"data":data,
        "entropy":STANDARD.encode(b"opai.backup.credential.v1")}),
    )?;
    let value = text(&response["value"]).trim();
    ensure!(
        !value.is_empty() && value.len() <= CHUNK,
        "DPAPI 没有返回有效凭据。"
    );
    Ok(value.to_owned())
}

pub(super) fn protect(batch: &str, digest: &str) -> Result<String> {
    let payload = json!({"app":"opai","kind":"backup-source","credentialVersion":1,"formatVersion":1,
        "batchId":batch,"manifestSha256":digest,"createdAt":now(),"hardwareUuid":hardware()});
    dpapi("protect", &STANDARD.encode(serde_json::to_vec(&payload)?))
}

fn verdict(
    payload: &Value,
    batch: &str,
    digest: &str,
    local: &Value,
) -> (&'static str, &'static str, &'static str, &'static str) {
    if payload["credentialVersion"]
        .as_u64()
        .is_some_and(|v| v != 1)
    {
        return (
            "unconfirmed",
            "不支持该凭据版本。",
            "missing",
            "unsupported",
        );
    }
    let stored = &payload["hardwareUuid"];
    let uuid_valid = match text(&stored["status"]) {
        "ok" => {
            stored["digestVersion"] == 1
                && text(&stored["digest"]).len() == 64
                && text(&stored["digest"])
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit())
        }
        "unavailable" => !text(&stored["reason"]).is_empty(),
        _ => false,
    };
    if payload["app"] != "opai"
        || payload["kind"] != "backup-source"
        || payload["credentialVersion"] != 1
        || payload["formatVersion"] != 1
        || payload["batchId"] != batch
        || !uuid_valid
        || DateTime::parse_from_rfc3339(text(&payload["createdAt"])).is_err()
        || !text(&payload["manifestSha256"]).eq_ignore_ascii_case(digest)
    {
        return (
            "invalid",
            "凭据、批次或清单摘要无效。",
            "missing",
            "invalid",
        );
    }
    if stored["status"] != "ok" || local["status"] != "ok" {
        return (
            "match",
            "本机凭据通过，未取得完整的硬件标识。",
            "missing",
            "valid",
        );
    }
    if text(&stored["digest"]).eq_ignore_ascii_case(text(&local["digest"])) {
        ("match", "本机凭据与硬件标识均匹配。", "matched", "valid")
    } else {
        (
            "mismatch",
            "备份中的硬件标识与本机不一致。",
            "mismatch",
            "valid",
        )
    }
}

pub(super) fn info(
    header: &Value,
    digest: &str,
    credential: Option<&[u8]>,
    local: &Value,
) -> Value {
    let (verdict, reason, cross, status) = match credential {
        None => ("unconfirmed", "未找到批次凭据。", "missing", "missing"),
        Some(bytes) => match dpapi("unprotect", String::from_utf8_lossy(bytes).trim()) {
            Err(_) => (
                "unconfirmed",
                "本机无法解密该批次凭据。",
                "missing",
                "invalid",
            ),
            Ok(plain) => {
                let payload = STANDARD
                    .decode(plain)
                    .ok()
                    .and_then(|b| serde_json::from_slice(&b).ok())
                    .unwrap_or(Value::Null);
                verdict(&payload, text(&header["batchId"]), digest, local)
            }
        },
    };
    json!({"batchId":header["batchId"],"createdAt":header["createdAt"],"files":header["files"],
        "bytes":header["bytes"],"machineName":header["machineName"],"toolVersion":header["toolVersion"],
        "verdict":verdict,"verdictReason":reason,"hardwareCrossCheck":cross,"credential":status})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_restore_requires_batch_and_digest() {
        let local = json!({"status":"ok","digestVersion":1,"digest":"a".repeat(64)});
        let payload = json!({"app":"opai","kind":"backup-source","credentialVersion":1,"formatVersion":1,
            "batchId":"test","createdAt":now(),"manifestSha256":"b".repeat(64),"hardwareUuid":local});
        assert_eq!(
            verdict(&payload, "test", &"b".repeat(64), &local).0,
            "match"
        );
        assert_eq!(
            verdict(&payload, "other", &"b".repeat(64), &local).0,
            "invalid"
        );
        assert_eq!(
            verdict(&payload, "test", &"a".repeat(64), &local).0,
            "invalid"
        );
        let other = json!({"status":"ok","digestVersion":1,"digest":"c".repeat(64)});
        assert_eq!(
            verdict(&payload, "test", &"b".repeat(64), &other).0,
            "mismatch"
        );
    }
}
