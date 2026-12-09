//! QuestieDB Forever NPC decoding: the `X-Npc-<id>-S` lines of `QuestieDB_Forever.toc`, the base64 layer, the NPC metadata
//! list and the OpenMap classification.
//!
//! Pure: the caller reads the TOC file and passes its text in. Mirrors `importer/src/wowmap_import/npcs.py`
//! (`parse_questiedb_toc`, `classify_npc`, `decode_questiedb_value`, `OPENMAP_ICON_MAP`). Lines follow Python's
//! universal-newline reading of the file, and base64 follows `base64.b64decode` in its default non-validating mode.
//! Integer fields are `i128` because Python integers have no width; the database layer checks the column ranges.

use std::collections::HashMap;

use crate::addon_cbor::{CborValue, decode_cbor};
use crate::error::{Result, format_error};

/// Service flag bits of the QuestieDB `npcFlags` field (the WoW `UNIT_NPC_FLAG_*` values).
pub struct NpcFlag;

impl NpcFlag {
    /// No service flag.
    pub const NONE: i128 = 0;
    /// The NPC offers a gossip menu.
    pub const GOSSIP: i128 = 1;
    /// The NPC gives quests.
    pub const QUEST_GIVER: i128 = 2;
    /// The NPC sells items.
    pub const VENDOR: i128 = 4;
    /// The NPC is a flight master.
    pub const FLIGHT_MASTER: i128 = 8;
    /// The NPC trains a class or a profession.
    pub const TRAINER: i128 = 16;
    /// The NPC is a spirit healer.
    pub const SPIRIT_HEALER: i128 = 32;
    /// The NPC is a spirit guide.
    pub const SPIRIT_GUIDE: i128 = 64;
    /// The NPC is an innkeeper.
    pub const INNKEEPER: i128 = 128;
    /// The NPC is a banker.
    pub const BANKER: i128 = 256;
    /// The NPC sells guild charters.
    pub const PETITIONER: i128 = 512;
    /// The NPC sells tabards.
    pub const TABARD_DESIGNER: i128 = 1024;
    /// The NPC is a battlemaster.
    pub const BATTLEMASTER: i128 = 2048;
    /// The NPC is an auctioneer.
    pub const AUCTIONEER: i128 = 4096;
    /// The NPC is a stable master.
    pub const STABLEMASTER: i128 = 8192;
    /// The NPC repairs items.
    pub const REPAIR: i128 = 16384;
    /// The NPC is a barber.
    pub const BARBER: i128 = 33_554_432;
    /// The NPC is a transmogrifier.
    pub const TRANSMOGRIFIER: i128 = 536_870_912;
}

/// Creature entry of the spirit healer, classified as a spirit service whatever its flags say.
const SPIRIT_HEALER_NPC_ID: i128 = 6491;

/// Service flags in the order the classifier tests them; the first flag set decides the service kind.
const SERVICE_PRIORITY: [(i128, &str); 8] = [
    (NpcFlag::REPAIR, "repair"),
    (NpcFlag::AUCTIONEER, "auctioneer"),
    (NpcFlag::BANKER, "banker"),
    (NpcFlag::INNKEEPER, "innkeeper"),
    (NpcFlag::STABLEMASTER, "stable"),
    (NpcFlag::BARBER, "barber"),
    (NpcFlag::TRANSMOGRIFIER, "transmogrifier"),
    (NpcFlag::VENDOR, "vendor"),
];

/// Words in a trainer's subname that mark a class trainer; any other trainer is a profession trainer.
const CLASS_TRAINER_KEYWORDS: [&str; 9] =
    ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"];

/// OpenMap icon texture of each icon key, in the Python dictionary's order. Keys are the service kinds, the flight master
/// key and the rank keys.
pub const OPENMAP_ICON_MAP: [(&str, &str); 18] = [
    ("vendor", r"Interface\GossipFrame\VendorGossipIcon"),
    ("repair", r"Interface\Minimap\Tracking\Repair"),
    ("innkeeper", r"Interface\Minimap\Tracking\Innkeeper"),
    ("banker", r"Interface\Minimap\Tracking\Banker"),
    ("mailbox", r"Interface\Minimap\Tracking\Mailbox"),
    ("auctioneer", r"Interface\Minimap\Tracking\Auctioneer"),
    ("stable", r"Interface\Minimap\Tracking\StableMaster"),
    ("class_trainer", r"Interface\Minimap\Tracking\Class"),
    ("prof_trainer", r"Interface\Minimap\Tracking\Profession"),
    ("spirit", r"Interface\Minimap\ObjectIcons"),
    ("flight_master", r"Interface\Minimap\Tracking\FlightMaster"),
    ("barber", r"Interface\Minimap\Tracking\Barbershop"),
    ("transmogrifier", r"Interface\Minimap\Tracking\Transmogrifier"),
    ("rare", r"Interface\TargetingFrame\UI-RaidTargetingIcon_8"),
    ("rare_elite", r"Interface\TargetingFrame\UI-RaidTargetingIcon_8"),
    ("elite", r"Interface\TargetingFrame\UI-RaidTargetingIcon_1"),
    ("boss", r"Interface\TargetingFrame\UI-TargetingFrame-Skull"),
    ("normal", r"Interface\Minimap\ObjectIcons"),
];

/// One NPC decoded from QuestieDB Forever, as the importer stores it in the `npcs` table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpcRecord {
    /// Creature entry id, the key of the `npcs` table.
    pub id: i128,
    /// Display name; `NPC <id>` when the source name is empty.
    pub name: String,
    /// Subname (title), or `None` when the source has none.
    pub subname: Option<String>,
    /// `alliance`, `horde` or `neutral`.
    pub faction: &'static str,
    /// `service`, `flight_master`, `normal`, `elite`, `rare`, `rare_elite` or `boss`.
    pub category: &'static str,
    /// The service kind for a `service` category, or `None`.
    pub service_kind: Option<&'static str>,
    /// Creature rank: 0 normal, 1 elite, 2 rare elite, 3 boss, 4 rare; any other value counts as normal in the category.
    pub rank: i128,
    /// The raw `npcFlags` bitmask.
    pub npc_flags: i128,
}

/// Classifies an NPC into `(category, service_kind, icon key)`.
///
/// Flight masters win first; then the spirit healer entry and the spirit flags; then the service flags in
/// [`SERVICE_PRIORITY`]; then trainers, split by subname; then the rank decides the category.
///
/// # Arguments
///
/// * `npc_id` - Creature entry id.
/// * `npc_flags` - The `npcFlags` bitmask.
/// * `rank` - The creature rank.
/// * `subname` - The subname, if any; used to tell class trainers from profession trainers.
///
/// # Returns
///
/// The category, the service kind (`None` unless the NPC is a service) and the icon key.
pub fn classify_npc(
    npc_id: i128,
    npc_flags: i128,
    rank: i128,
    subname: Option<&str>,
) -> (&'static str, Option<&'static str>, &'static str) {
    if npc_flags & NpcFlag::FLIGHT_MASTER != 0 {
        return ("flight_master", None, "flight_master");
    }
    if npc_id == SPIRIT_HEALER_NPC_ID || npc_flags & (NpcFlag::SPIRIT_HEALER | NpcFlag::SPIRIT_GUIDE) != 0 {
        return ("service", Some("spirit"), "spirit");
    }
    for (flag, service_kind) in SERVICE_PRIORITY {
        if npc_flags & flag != 0 {
            return ("service", Some(service_kind), service_kind);
        }
    }
    if npc_flags & NpcFlag::TRAINER != 0 {
        let lowered = subname.unwrap_or("").to_lowercase();
        let is_class = CLASS_TRAINER_KEYWORDS.iter().any(|keyword| lowered.contains(*keyword));
        let trainer_kind = if is_class { "class_trainer" } else { "prof_trainer" };
        return ("service", Some(trainer_kind), trainer_kind);
    }
    let category = match rank {
        1 => "elite",
        2 => "rare_elite",
        3 => "boss",
        4 => "rare",
        _ => "normal",
    };
    (category, None, category)
}

/// Decodes a base64 string the way Python's `base64.b64decode` does in its default non-validating mode.
///
/// Characters outside the base64 alphabet are skipped. A `=` after at least two data characters of a quad ends the
/// input once the quad is complete, and the rest is ignored. Otherwise the input must end on a full quad.
///
/// # Arguments
///
/// * `payload` - The base64 text, with the TOC `~` chunk markers already removed.
///
/// # Returns
///
/// The decoded bytes.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the text is not ASCII, or when it ends with an incomplete quad (one
/// leftover data character, or two or three without padding).
pub fn decode_base64(payload: &str) -> Result<Vec<u8>> {
    if !payload.is_ascii() {
        return Err(format_error("string argument should contain only ASCII characters"));
    }
    let mut out = Vec::with_capacity(payload.len() / 4 * 3);
    let mut quad_pos: u8 = 0;
    let mut pads: usize = 0;
    let mut data_chars: usize = 0;
    let mut leftchar: u8 = 0;
    for &byte in payload.as_bytes() {
        if byte == b'=' {
            if quad_pos >= 2 {
                pads += 1;
                if usize::from(quad_pos) + pads >= 4 {
                    return Ok(out);
                }
            }
            continue;
        }
        let Some(value) = base64_value(byte) else {
            continue;
        };
        pads = 0;
        data_chars += 1;
        match quad_pos {
            0 => {
                quad_pos = 1;
                leftchar = value;
            }
            1 => {
                quad_pos = 2;
                out.push((leftchar << 2) | (value >> 4));
                leftchar = value & 0x0F;
            }
            2 => {
                quad_pos = 3;
                out.push((leftchar << 4) | (value >> 2));
                leftchar = value & 0x03;
            }
            _ => {
                quad_pos = 0;
                out.push((leftchar << 6) | value);
                leftchar = 0;
            }
        }
    }
    match quad_pos {
        0 => Ok(out),
        1 => Err(format_error(format!(
            "Invalid base64-encoded string: number of data characters ({data_chars}) cannot be 1 more than a multiple of 4"
        ))),
        _ => Err(format_error("Incorrect padding")),
    }
}

/// Value of one base64 alphabet character (`A-Z`, `a-z`, `0-9`, `+`, `/`).
///
/// # Arguments
///
/// * `byte` - The ASCII byte.
///
/// # Returns
///
/// The 6-bit value, or `None` for a byte outside the alphabet.
fn base64_value(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Decodes a base64 CBOR payload of a QuestieDB entry into a CBOR item.
///
/// # Arguments
///
/// * `payload` - The base64 text of one entry, chunks already joined.
///
/// # Returns
///
/// The first CBOR item of the decoded bytes.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the base64 layer or the CBOR layer fails.
pub fn decode_questiedb_value(payload: &str) -> Result<CborValue> {
    let raw = decode_base64(payload)?;
    decode_cbor(&raw)
}

/// Decodes the NPC entries of `QuestieDB_Forever.toc`.
///
/// Each `## X-Npc-<id>-S:` line contributes one chunk of its entry, in file order; the chunks of an entry are joined
/// after their leading `~` markers are removed. Entries come out in the order their id first appears. An entry whose
/// decoded value is not a list of at least 15 items is skipped.
///
/// # Arguments
///
/// * `text` - The full text of the TOC file.
///
/// # Returns
///
/// The decoded NPCs, every one classified.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when an id is out of the `i128` range, or when any entry fails to decode
/// (the whole file is rejected, as the Python importer does).
pub fn parse_toc(text: &str) -> Result<Vec<NpcRecord>> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut groups: Vec<(i128, String)> = Vec::new();
    let mut slot_of: HashMap<i128, usize> = HashMap::new();
    for line in normalized.split('\n') {
        let Some((npc_id, chunk)) = match_npc_line(line)? else {
            continue;
        };
        let slot = match slot_of.get(&npc_id) {
            Some(slot) => *slot,
            None => {
                groups.push((npc_id, String::new()));
                let slot = groups.len() - 1;
                slot_of.insert(npc_id, slot);
                slot
            }
        };
        groups[slot].1.push_str(chunk.trim_start_matches('~'));
    }

    let mut records = Vec::new();
    for (npc_id, payload) in &groups {
        let CborValue::Array(items) = decode_questiedb_value(payload)? else {
            continue;
        };
        if items.len() < 15 {
            continue;
        }
        records.push(build_record(*npc_id, &items));
    }
    Ok(records)
}

/// Matches one TOC line against `^##\s*X-Npc-(\d+)-S:\s*(.*)$` and returns the id and the rest of the line.
///
/// `\s` follows Python's `str` whitespace (including the information separators `U+001C` to `U+001F`). `\d` is limited
/// to ASCII digits.
///
/// # Arguments
///
/// * `line` - One line of the TOC, without its terminator.
///
/// # Returns
///
/// The NPC id and the text after the colon and its whitespace, or `None` when the line is not an NPC entry.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the id does not fit in `i128`.
fn match_npc_line(line: &str) -> Result<Option<(i128, &str)>> {
    let Some(rest) = line.strip_prefix("##") else {
        return Ok(None);
    };
    let Some(rest) = rest.trim_start_matches(is_python_space).strip_prefix("X-Npc-") else {
        return Ok(None);
    };
    let digit_count = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digit_count == 0 {
        return Ok(None);
    }
    let (digits, rest) = rest.split_at(digit_count);
    let Some(rest) = rest.strip_prefix("-S:") else {
        return Ok(None);
    };
    let value = rest.trim_start_matches(is_python_space);
    Ok(Some((parse_npc_id(digits)?, value)))
}

/// Parses a run of ASCII digits into an id.
///
/// # Arguments
///
/// * `digits` - The digits, at least one.
///
/// # Returns
///
/// The integer value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the value does not fit in `i128`.
fn parse_npc_id(digits: &str) -> Result<i128> {
    digits
        .bytes()
        .try_fold(0_i128, |acc, digit| acc.checked_mul(10)?.checked_add(i128::from(digit - b'0')))
        .ok_or_else(|| format_error(format!("NPC id {digits} is out of range")))
}

/// Whether a character is whitespace for Python's `\s` and `str.isspace()`.
///
/// # Arguments
///
/// * `character` - The character to test.
///
/// # Returns
///
/// `true` for the Unicode whitespace characters and the information separators `U+001C` to `U+001F`.
fn is_python_space(character: char) -> bool {
    character.is_whitespace() || ('\u{1C}'..='\u{1F}').contains(&character)
}

/// Builds the record of one decoded entry. The caller guarantees at least 15 items.
///
/// # Arguments
///
/// * `npc_id` - Creature entry id.
/// * `items` - The decoded list of the entry; indices 0, 5, 12, 13 and 14 are read.
///
/// # Returns
///
/// The classified record.
fn build_record(npc_id: i128, items: &[CborValue]) -> NpcRecord {
    let name = if items[0].is_truthy() { items[0].py_str() } else { format!("NPC {npc_id}") };
    let rank = python_int_or_zero(&items[5]);
    let faction = match &items[12] {
        CborValue::Text(text) if text == "A" => "alliance",
        CborValue::Text(text) if text == "H" => "horde",
        _ => "neutral",
    };
    let subname = if items[13].is_truthy() { Some(items[13].py_str()) } else { None };
    let npc_flags = python_int_or_zero(&items[14]);
    let (category, service_kind, _) = classify_npc(npc_id, npc_flags, rank, subname.as_deref());
    NpcRecord { id: npc_id, name, subname, faction, category, service_kind, rank, npc_flags }
}

/// The importer's `int(value or 0) if isinstance(value, int) else 0`: integers and booleans give their value, anything
/// else gives 0.
///
/// # Arguments
///
/// * `value` - The decoded field.
///
/// # Returns
///
/// The integer value.
fn python_int_or_zero(value: &CborValue) -> i128 {
    match value {
        CborValue::Int(number) => *number,
        CborValue::Bool(flag) => i128::from(*flag),
        _ => 0,
    }
}
