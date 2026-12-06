//! Retrieval tokenization (extracted from `retrieval.rs`).
//!
//! Split 2026-12: the CJK-aware tokenizer is pure (no DB, no constants) so it
//! lives on its own for unit testing. `retrieval.rs` re-exports these names so
//! existing `crate::retrieval::tokenize` paths keep working.

/// Split a query into deduped lowercase tokens.
///
/// CJK characters become unigram + bigram tokens; latin words shorter than two
/// chars are dropped (stopword-adjacent noise).
pub fn tokenize(query: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut cjk: Vec<char> = Vec::new();
    for ch in query.to_lowercase().chars() {
        if ch.is_whitespace()
            || matches!(
                ch,
                ',' | '.'
                    | '、'
                    | '。'
                    | '，'
                    | '．'
                    | '!'
                    | '?'
                    | ':'
                    | ';'
                    | '('
                    | ')'
                    | '['
                    | ']'
                    | '"'
                    | '\''
                    | '/'
                    | '|'
                    | '·'
                    | '「'
                    | '」'
            )
        {
            flush_word(&mut word, &mut tokens);
            flush_cjk(&mut cjk, &mut tokens);
        } else if is_cjk(ch) {
            flush_word(&mut word, &mut tokens);
            cjk.push(ch);
        } else {
            flush_cjk(&mut cjk, &mut tokens);
            word.push(ch);
        }
    }
    flush_word(&mut word, &mut tokens);
    flush_cjk(&mut cjk, &mut tokens);
    tokens.sort();
    tokens.dedup();
    tokens
}

pub fn is_cjk(ch: char) -> bool {
    let c = ch as u32;
    (0x3040..=0x30FF).contains(&c)       // kana
        || (0x3400..=0x4DBF).contains(&c) // CJK extension A
        || (0x4E00..=0x9FFF).contains(&c) // CJK unified
        || (0xF900..=0xFAFF).contains(&c) // compatibility
        || (0xFF66..=0xFF9F).contains(&c) // halfwidth kana
        || (0x20000..=0x2FA1F).contains(&c) // extensions B+
}

pub fn flush_word(word: &mut String, tokens: &mut Vec<String>) {
    if word.chars().count() > 1 {
        tokens.push(word.clone());
    }
    word.clear();
}

pub fn flush_cjk(cjk: &mut Vec<char>, tokens: &mut Vec<String>) {
    for ch in cjk.iter() {
        tokens.push(ch.to_string());
    }
    for pair in cjk.windows(2) {
        tokens.push(format!("{}{}", pair[0], pair[1]));
    }
    cjk.clear();
}

pub fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut clipped: String = text.chars().take(max).collect();
    clipped.push('…');
    clipped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_dedups_and_lowercases() {
        assert_eq!(tokenize("Hello hello"), vec!["hello".to_string()]);
    }

    #[test]
    fn tokenize_cjk_unigram_bigram() {
        let tokens = tokenize("日本語");
        assert!(tokens.contains(&"日".to_string()));
        assert!(tokens.contains(&"日本".to_string()));
    }

    #[test]
    fn clip_appends_ellipsis() {
        assert_eq!(clip("abcdef", 3), "abc…".to_string());
        assert_eq!(clip("ab", 3), "ab".to_string());
    }
}
