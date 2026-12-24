//! Check member names before decoding into a map that would keep only the
//! last occurrence. Discard scalar values, including old credentials.
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use std::{collections::HashSet, fmt};

pub(super) enum Structure {
    Checked,
    Damaged,
    Ambiguous,
}

pub(super) fn inspect(data: &[u8]) -> Structure {
    let mut parser = serde_json::Deserializer::from_slice(data);
    let mut scan = Scan {
        depth: 0,
        remaining: 65_536,
    };
    match scan.deserialize(&mut parser).and_then(|()| parser.end()) {
        Ok(()) => Structure::Checked,
        // The visitor reports duplicate names and exhausted limits as data
        // errors. A later syntax error must not undo an earlier rejection.
        Err(error) if error.is_data() => Structure::Ambiguous,
        Err(_) => Structure::Damaged,
    }
}

struct Scan {
    depth: u8,
    remaining: usize,
}

impl<'de> DeserializeSeed<'de> for &mut Scan {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, parser: D) -> Result<(), D::Error> {
        // Stop before serde_json's own 128-level syntax error. A file that
        // exceeds the budget must never be mistaken for an ordinary truncation.
        if self.depth == 127 || self.remaining == 0 {
            return Err(de::Error::custom("configuration structure limit"));
        }
        self.depth += 1;
        self.remaining -= 1;
        let result = parser.deserialize_any(&mut *self);
        self.depth -= 1;
        result
    }
}

impl<'de> Visitor<'de> for &mut Scan {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<(), M::Error> {
        let mut names = HashSet::new();
        while let Some(name) = map.next_key::<String>()? {
            if !names.insert(name) {
                return Err(de::Error::custom("duplicate configuration member"));
            }
            map.next_value_seed(&mut *self)?;
        }
        Ok(())
    }

    fn visit_seq<S: SeqAccess<'de>>(self, mut seq: S) -> Result<(), S::Error> {
        while seq.next_element_seed(&mut *self)?.is_some() {}
        Ok(())
    }

    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
}
