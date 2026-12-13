//! The generation value: its hexadecimal form and the inputs that are refused.

use navmesh::{Generation, NavError};

#[test]
fn a_generation_round_trips_through_its_hex_form() {
    let parsed = Generation::parse_hex("0123456789abcdef").unwrap();
    assert_eq!(parsed, Generation(0x0123_4567_89ab_cdef));
    assert_eq!(parsed.to_hex(), "0123456789abcdef");
    assert_eq!(Generation(0).to_hex(), "0000000000000000");
    assert_eq!(Generation(u64::MAX).to_hex(), "ffffffffffffffff");
    assert_eq!(Generation(0xabc).to_hex().len(), 16);
}

#[test]
fn only_sixteen_lowercase_hex_characters_are_accepted() {
    let refused = [
        "0123456789abcde",
        "0123456789abcdef0",
        "",
        "0123456789ABCDEF",
        "0123456789abcdeF",
        "0123456789abcdeg",
        "+123456789abcdef",
        "0x23456789abcdef",
        " 123456789abcdef",
        "0123456789abcde\u{e9}",
        "\u{e9}123456789abcd",
    ];
    for text in refused {
        let result = Generation::parse_hex(text);
        assert!(
            matches!(result, Err(NavError::InvalidArgument(_))),
            "{text:?}"
        );
    }
}

#[test]
fn the_parser_agrees_with_the_rule_on_random_text() {
    let alphabet: Vec<char> = "0123456789abcdefABCDEFxX+- \u{e9}g".chars().collect();
    let mut state: u64 = 0x2545_f491_4f6c_dd1d;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    for _ in 0..2000 {
        let length = usize::try_from(next() % 20).unwrap();
        let text: String = (0..length)
            .map(|_| alphabet[usize::try_from(next() % 29).unwrap()])
            .collect();
        let is_valid = text.len() == 16
            && text
                .chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c));
        match Generation::parse_hex(&text) {
            Ok(generation) => {
                assert!(is_valid, "{text:?}");
                assert_eq!(generation.to_hex(), text);
            }
            Err(_) => assert!(!is_valid, "{text:?}"),
        }
    }
}
