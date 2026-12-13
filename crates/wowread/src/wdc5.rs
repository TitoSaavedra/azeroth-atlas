//! Reader for the client's WDC5 table container (`.db2` files).
//!
//! The reader is pure: it takes the decoded bytes of one table and a [`TableSchema`] that names the expected layout
//! hash and the columns, and gives typed access to the rows. Header, sections, field storage, pallet and common data,
//! id lists, copy tables and encrypted sections are handled; sparse tables are refused.
//!
//! Everything is little-endian. Rows that live in an encrypted section are skipped and counted in
//! [`Wdc5Report`]; nothing here decrypts.

use std::collections::HashMap;
use std::ops::Range;

/// The four magic bytes that open every WDC5 file.
pub const WDC5_MAGIC: [u8; 4] = *b"WDC5";

/// Size in bytes of the fixed WDC5 header (magic, schema version, schema string and the counters).
pub const WDC5_HEADER_BYTES: usize = 204;

/// Size in bytes of one section header.
const SECTION_HEADER_BYTES: usize = 40;

/// Size in bytes of one field meta entry (`size` `i16`, `position` `u16`).
const FIELD_META_BYTES: u64 = 4;

/// Size in bytes of one field storage info entry.
const FIELD_STORAGE_INFO_BYTES: usize = 24;

/// Size in bytes of one common-data pair (record id, value) and of one copy-table pair (destination, source).
const PAIR_BYTES: usize = 8;

/// Header flag: the table is sparse (offset map instead of fixed records).
const FLAG_SPARSE: u16 = 0x1;

/// Header flag: every section carries an id list.
const FLAG_ID_LIST: u16 = 0x4;

/// Widest field the accessors read, in bits.
const MAX_FIELD_BITS: u32 = 32;

/// How one column is stored inside the records of a table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageKind {
    /// Stored as is in the record, one fixed width per element (storage type 0).
    Plain,
    /// Bit-packed integer in the record (storage type 1).
    Immediate {
        /// True when the file flags the value as signed.
        signed: bool,
    },
    /// Value kept in the common block; rows without an entry take the default (storage type 2).
    Common {
        /// Value of every row that has no pair in the common block.
        default: u32,
    },
    /// The record stores an index into the pallet block of the column (storage type 3).
    Pallet,
    /// The record stores an index into a pallet block of fixed-size arrays (storage type 4).
    PalletArray {
        /// Number of `u32` elements of each pallet entry.
        cardinality: u32,
    },
    /// Bit-packed signed integer in the record (storage type 5).
    SignedImmediate,
}

/// Type a schema declares for a column. An accessor checks it only when the column is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    /// Unsigned 32-bit integer (narrower stored widths are zero-extended).
    U32,
    /// Signed 32-bit integer (narrower stored widths are sign-extended).
    I32,
    /// IEEE 754 single precision float.
    F32,
    /// String stored as an offset into the string block.
    String,
    /// Record id stored inline in the record; read with [`Row::u32`].
    InlineId,
}

/// One column of a [`TableSchema`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FieldSpec {
    /// Column name as the community definitions spell it.
    pub name: &'static str,
    /// Declared type, checked when an accessor reads the column.
    pub ty: FieldType,
    /// Array length; `1` for a scalar column.
    pub len: u16,
}

/// The layout a caller expects of one table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TableSchema {
    /// Table name, used in errors and in [`Wdc5Report`].
    pub name: &'static str,
    /// `FileDataID` of the table in the client.
    pub file_data_id: u32,
    /// Layout hashes the schema accepts; rows decode only when the file carries one of them.
    pub layout_hashes: &'static [u32],
    /// Every column in file order, read or not, so the field count matches the file.
    pub fields: &'static [FieldSpec],
    /// True when a pallet-array column before a pallet column is proven to follow column order.
    pub pallet_column_order_proven: bool,
}

/// What a parse found besides the rows themselves.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wdc5Report {
    /// Name of the table schema.
    pub table: &'static str,
    /// Layout hash of the file.
    pub layout_hash: u32,
    /// Record count the header declares for the whole table.
    pub header_rows: u32,
    /// Rows of the clear sections.
    pub decoded_rows: u32,
    /// Rows added by copy tables.
    pub copied_rows: u32,
    /// Rows that live in encrypted sections and were skipped.
    pub skipped_encrypted_rows: u32,
    /// Number of encrypted sections that were skipped.
    pub skipped_encrypted_sections: u16,
    /// Ids that the header lists for the skipped encrypted sections.
    pub skipped_encrypted_ids: Vec<u32>,
}

/// One problem found while parsing or reading a table.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum Wdc5Error {
    /// The file does not start with `WDC5`.
    #[error("bad magic {found:?}")]
    BadMagic {
        /// The four bytes found at the start of the file.
        found: [u8; 4],
    },
    /// A block runs past the end of the file.
    #[error("{table}: truncated {what}")]
    Truncated {
        /// Table name.
        table: &'static str,
        /// The block that is cut short.
        what: &'static str,
        /// Bytes the file would need for the block.
        need: u64,
        /// Bytes the file has.
        have: u64,
    },
    /// The layout hash of the file is not one the schema accepts.
    #[error("{table}: layout hash {found:#010x} not accepted")]
    LayoutMismatch {
        /// Table name.
        table: &'static str,
        /// Layout hash of the file.
        found: u32,
    },
    /// The field counts of the header and of the schema disagree.
    #[error("{table}: field counts differ")]
    FieldCountMismatch {
        /// Table name.
        table: &'static str,
        /// `field_count` of the header.
        field_count: u32,
        /// `total_field_count` of the header.
        total_field_count: u32,
        /// Number of columns of the schema.
        schema: u32,
    },
    /// A pallet-array column comes before a pallet column and the schema does not prove the order.
    #[error("{table}: pallet-array column {column} precedes a pallet column")]
    AmbiguousPalletOrder {
        /// Table name.
        table: &'static str,
        /// The pallet-array column.
        column: u16,
    },
    /// A clear section follows an encrypted one.
    #[error("{table}: clear section {section} after an encrypted one")]
    EncryptedSectionOrder {
        /// Table name.
        table: &'static str,
        /// Index of the clear section.
        section: u16,
    },
    /// The file uses a feature this reader does not handle.
    #[error("{table}: unsupported {what}")]
    Unsupported {
        /// Table name.
        table: &'static str,
        /// The feature or inconsistent size.
        what: &'static str,
    },
    /// The id list of a section does not match its records.
    #[error("{table}: id list of section {section} does not match its records")]
    IdListMismatch {
        /// Table name.
        table: &'static str,
        /// Index of the section.
        section: u16,
    },
    /// An accessor asked for a type the schema does not declare for the column.
    #[error("{table}: column {field} is not {expected:?}")]
    FieldType {
        /// Table name.
        table: &'static str,
        /// The column.
        field: u16,
        /// The type the accessor reads.
        expected: FieldType,
    },
    /// A column or an element is out of range.
    #[error("{table}: column {field} element {elem} out of range")]
    Index {
        /// Table name.
        table: &'static str,
        /// The column.
        field: u16,
        /// The element.
        elem: u16,
    },
    /// A string offset points outside the string block or at bytes that are not UTF-8.
    #[error("{table}: bad string in row {id} column {field}")]
    BadString {
        /// Table name.
        table: &'static str,
        /// Id of the row.
        id: u32,
        /// The column.
        field: u16,
        /// The offset stored in the record.
        offset: u32,
    },
}

/// Every problem found while decoding a table, so that none is hidden behind the first.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{table}: {} decode problem(s)", .errors.len())]
pub struct Wdc5Errors {
    /// Table name.
    pub table: &'static str,
    /// The problems, in the order they were found.
    pub errors: Vec<Wdc5Error>,
}

/// Fixed header counters the reader keeps.
#[derive(Debug, Clone, Copy)]
struct Header {
    record_count: u32,
    field_count: u32,
    record_size: u32,
    layout_hash: u32,
    flags: u16,
    id_index: u16,
    total_field_count: u32,
    field_storage_info_size: u32,
    common_data_size: u32,
    pallet_data_size: u32,
    section_count: u32,
}

/// Section header fields the reader keeps.
#[derive(Debug, Clone, Copy)]
struct RawSection {
    tact_key_hash: u64,
    file_offset: u32,
    record_count: u32,
    string_table_size: u32,
    id_list_size: u32,
    copy_table_count: u32,
    relationship_data_size: u32,
}

/// One column: where its bits are and how they are stored.
#[derive(Debug, Clone)]
struct Column<'a> {
    offset_bits: u32,
    size_bits: u32,
    kind: StorageKind,
    pallet: &'a [u8],
    common: HashMap<u32, u32>,
}

/// One section of the file.
#[derive(Debug, Clone)]
struct Section {
    keyed: bool,
    records: Range<usize>,
    strings: Range<usize>,
    first_record: u64,
    string_start: u64,
    ids: Vec<u32>,
}

/// Records and string bytes that come before a section in the whole table.
#[derive(Debug, Clone, Copy)]
struct SectionPosition {
    first_record: u64,
    string_start: u64,
}

/// A row added by a copy table: the record of the source under a new id.
#[derive(Debug, Clone, Copy)]
struct CopyRow {
    section: usize,
    record: usize,
    source_id: u32,
    id: u32,
}

/// A parsed WDC5 table: header, sections, column storage and ids; rows are read on demand.
#[derive(Debug, Clone)]
pub struct Wdc5<'a> {
    bytes: &'a [u8],
    schema: &'static TableSchema,
    layout_hash: u32,
    header_rows: u32,
    id_index: u16,
    record_size: usize,
    string_base: u64,
    columns: Vec<Column<'a>>,
    sections: Vec<Section>,
    copies: Vec<CopyRow>,
    skipped_encrypted_rows: u32,
    skipped_encrypted_sections: u16,
    skipped_encrypted_ids: Vec<u32>,
}

impl<'a> Wdc5<'a> {
    /// Parses the container and checks it against a schema.
    ///
    /// The declared type of a column is not compared with its stored width here: an accessor checks the type of the
    /// column it reads, so an unread column never fails a parse.
    ///
    /// # Arguments
    ///
    /// * `bytes` - The decoded bytes of one table.
    /// * `schema` - The layout the caller expects.
    ///
    /// # Returns
    ///
    /// The parsed table, borrowing `bytes`.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::BadMagic`], [`Wdc5Error::Truncated`], [`Wdc5Error::LayoutMismatch`],
    /// [`Wdc5Error::FieldCountMismatch`], [`Wdc5Error::AmbiguousPalletOrder`], [`Wdc5Error::EncryptedSectionOrder`],
    /// [`Wdc5Error::Unsupported`] or [`Wdc5Error::IdListMismatch`] as the first problem found.
    pub fn parse(bytes: &'a [u8], schema: &'static TableSchema) -> Result<Self, Wdc5Error> {
        let table = schema.name;
        let header = read_header(bytes, table)?;
        let accepts_layout = schema.layout_hashes.contains(&header.layout_hash);
        if !accepts_layout {
            return Err(Wdc5Error::LayoutMismatch {
                table,
                found: header.layout_hash,
            });
        }
        if header.flags & FLAG_SPARSE != 0 {
            return Err(Wdc5Error::Unsupported {
                table,
                what: "sparse",
            });
        }
        check_field_counts(&header, schema)?;

        let mut cursor = WDC5_HEADER_BYTES as u64;
        let section_headers = take(
            bytes,
            &mut cursor,
            u64::from(header.section_count) * SECTION_HEADER_BYTES as u64,
            table,
            "section headers",
        )?;
        take(
            bytes,
            &mut cursor,
            u64::from(header.total_field_count) * FIELD_META_BYTES,
            table,
            "field meta",
        )?;
        let storage_info = take(
            bytes,
            &mut cursor,
            u64::from(header.field_storage_info_size),
            table,
            "field storage info",
        )?;
        let pallet_block = take(
            bytes,
            &mut cursor,
            u64::from(header.pallet_data_size),
            table,
            "pallet block",
        )?;
        let common_block = take(
            bytes,
            &mut cursor,
            u64::from(header.common_data_size),
            table,
            "common block",
        )?;
        let columns = build_columns(
            &bytes[storage_info],
            &bytes[pallet_block],
            &bytes[common_block],
            &header,
            schema,
        )?;

        let raw_sections = read_sections(&bytes[section_headers]);
        let mut skipped_encrypted_ids = Vec::new();
        for _ in raw_sections.iter().filter(|raw| raw.tact_key_hash != 0) {
            let count_range = take(bytes, &mut cursor, 4, table, "encrypted id list")?;
            let count = u32_at(&bytes[count_range], 0);
            let ids_range = take(
                bytes,
                &mut cursor,
                u64::from(count) * 4,
                table,
                "encrypted id list",
            )?;
            skipped_encrypted_ids.extend(bytes[ids_range].chunks_exact(4).map(|id| u32_at(id, 0)));
        }
        if let Some(first) = raw_sections.first() {
            let blocks_end_at_first_section = cursor == u64::from(first.file_offset);
            if !blocks_end_at_first_section {
                return Err(Wdc5Error::Unsupported {
                    table,
                    what: "header block layout",
                });
            }
        }

        let mut table_reader = Self {
            bytes,
            schema,
            layout_hash: header.layout_hash,
            header_rows: header.record_count,
            id_index: header.id_index,
            record_size: usize::try_from(header.record_size).unwrap_or(usize::MAX),
            string_base: u64::from(header.record_count) * u64::from(header.record_size),
            columns,
            sections: Vec::new(),
            copies: Vec::new(),
            skipped_encrypted_rows: 0,
            skipped_encrypted_sections: 0,
            skipped_encrypted_ids,
        };
        table_reader.read_section_data(&raw_sections, &header)?;
        Ok(table_reader)
    }

    /// Lists the rows of every clear section in file order, then the rows added by copy tables.
    ///
    /// # Returns
    ///
    /// An iterator over the rows; it borrows the table.
    #[must_use]
    pub fn rows(&self) -> RowIter<'_, 'a> {
        RowIter {
            table: self,
            section: 0,
            record: 0,
            copy: 0,
        }
    }

    /// Summarizes what the parse found.
    ///
    /// # Returns
    ///
    /// Row counts, skipped encrypted sections and their ids.
    #[must_use]
    pub fn report(&self) -> Wdc5Report {
        let decoded: usize = self.sections.iter().map(|section| section.ids.len()).sum();
        Wdc5Report {
            table: self.schema.name,
            layout_hash: self.layout_hash,
            header_rows: self.header_rows,
            decoded_rows: u32::try_from(decoded).unwrap_or(u32::MAX),
            copied_rows: u32::try_from(self.copies.len()).unwrap_or(u32::MAX),
            skipped_encrypted_rows: self.skipped_encrypted_rows,
            skipped_encrypted_sections: self.skipped_encrypted_sections,
            skipped_encrypted_ids: self.skipped_encrypted_ids.clone(),
        }
    }

    /// Reads the data of every section: records, strings, ids and copy tables.
    ///
    /// # Arguments
    ///
    /// * `raw_sections` - The section headers.
    /// * `header` - The file header.
    ///
    /// # Errors
    ///
    /// Returns the first problem: truncation, a clear section after an encrypted one, an id list that does not match
    /// its records or an unsupported inline id.
    fn read_section_data(
        &mut self,
        raw_sections: &[RawSection],
        header: &Header,
    ) -> Result<(), Wdc5Error> {
        let table = self.schema.name;
        let mut first_record: u64 = 0;
        let mut string_start: u64 = 0;
        let mut seen_encrypted = false;
        let mut copy_pairs: Vec<(usize, u32, u32)> = Vec::new();
        for (index, raw) in raw_sections.iter().enumerate() {
            let section_no = u16::try_from(index).unwrap_or(u16::MAX);
            if raw.tact_key_hash != 0 {
                seen_encrypted = true;
                self.skipped_encrypted_sections = self.skipped_encrypted_sections.saturating_add(1);
                self.skipped_encrypted_rows =
                    self.skipped_encrypted_rows.saturating_add(raw.record_count);
                self.sections.push(Section {
                    keyed: true,
                    records: 0..0,
                    strings: 0..0,
                    first_record,
                    string_start,
                    ids: Vec::new(),
                });
                first_record += u64::from(raw.record_count);
                continue;
            }
            if seen_encrypted {
                return Err(Wdc5Error::EncryptedSectionOrder {
                    table,
                    section: section_no,
                });
            }
            let position = SectionPosition {
                first_record,
                string_start,
            };
            let (section, pairs) = self.read_clear_section(raw, section_no, header, position)?;
            copy_pairs.extend(
                pairs
                    .into_iter()
                    .map(|(destination, source)| (self.sections.len(), destination, source)),
            );
            self.sections.push(section);
            first_record += u64::from(raw.record_count);
            string_start += u64::from(raw.string_table_size);
        }
        self.resolve_copies(&copy_pairs);
        Ok(())
    }

    /// Reads one clear section: records, string block, ids and copy pairs.
    ///
    /// # Arguments
    ///
    /// * `raw` - The section header.
    /// * `section_no` - Index of the section, for errors.
    /// * `header` - The file header.
    /// * `position` - Records and string bytes that precede the section.
    ///
    /// # Returns
    ///
    /// The section and its `(destination id, source id)` copy pairs.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::Truncated`] when a block runs past the file, [`Wdc5Error::IdListMismatch`] when the id
    /// list does not match the records and [`Wdc5Error::Unsupported`] for an unreadable inline id.
    fn read_clear_section(
        &self,
        raw: &RawSection,
        section_no: u16,
        header: &Header,
        position: SectionPosition,
    ) -> Result<(Section, Vec<(u32, u32)>), Wdc5Error> {
        let table = self.schema.name;
        let record_size = u64::from(header.record_size);
        let has_id_list = header.flags & FLAG_ID_LIST != 0;
        let mut cursor = u64::from(raw.file_offset);
        let records = take(
            self.bytes,
            &mut cursor,
            u64::from(raw.record_count) * record_size,
            table,
            "records",
        )?;
        let strings = take(
            self.bytes,
            &mut cursor,
            u64::from(raw.string_table_size),
            table,
            "string block",
        )?;
        let id_list = take(
            self.bytes,
            &mut cursor,
            u64::from(raw.id_list_size),
            table,
            "id list",
        )?;
        let copy_table = take(
            self.bytes,
            &mut cursor,
            u64::from(raw.copy_table_count) * PAIR_BYTES as u64,
            table,
            "copy table",
        )?;
        take(
            self.bytes,
            &mut cursor,
            u64::from(raw.relationship_data_size),
            table,
            "relationship data",
        )?;

        let expected_list_bytes = if has_id_list {
            u64::from(raw.record_count) * 4
        } else {
            0
        };
        if u64::from(raw.id_list_size) != expected_list_bytes {
            return Err(Wdc5Error::IdListMismatch {
                table,
                section: section_no,
            });
        }
        let ids = if has_id_list {
            self.bytes[id_list]
                .chunks_exact(4)
                .map(|id| u32_at(id, 0))
                .collect()
        } else {
            self.read_inline_ids(&records, raw.record_count)?
        };
        let pairs = self.bytes[copy_table]
            .chunks_exact(PAIR_BYTES)
            .map(|pair| (u32_at(pair, 0), u32_at(pair, 4)))
            .collect();
        let section = Section {
            keyed: false,
            records,
            strings,
            first_record: position.first_record,
            string_start: position.string_start,
            ids,
        };
        Ok((section, pairs))
    }

    /// Reads the ids stored in the records, from the schema's id column.
    ///
    /// # Arguments
    ///
    /// * `records` - Byte range of the records of the section.
    /// * `record_count` - Number of records of the section.
    ///
    /// # Returns
    ///
    /// One id per record.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::Unsupported`] when the id column is missing, not declared inline or not bit-packed, and
    /// [`Wdc5Error::Truncated`] when a record is too short to hold it.
    fn read_inline_ids(
        &self,
        records: &Range<usize>,
        record_count: u32,
    ) -> Result<Vec<u32>, Wdc5Error> {
        let table = self.schema.name;
        if record_count == 0 {
            return Ok(Vec::new());
        }
        let unsupported = |what| Wdc5Error::Unsupported { table, what };
        let id_column = usize::from(self.id_index);
        let spec = self.schema.fields.get(id_column);
        let declared_inline = spec.is_some_and(|spec| spec.ty == FieldType::InlineId);
        let column = self.columns.get(id_column);
        let (true, Some(column)) = (declared_inline, column) else {
            return Err(unsupported("inline id column"));
        };
        let is_bit_packed = matches!(
            column.kind,
            StorageKind::Plain | StorageKind::Immediate { .. } | StorageKind::SignedImmediate
        );
        let fits = column.size_bits <= MAX_FIELD_BITS && self.record_size > 0;
        if !is_bit_packed || !fits {
            return Err(unsupported("inline id storage"));
        }
        let mut ids = Vec::new();
        let block = &self.bytes[records.clone()];
        for record in block.chunks_exact(self.record_size) {
            let id = read_bits(record, u64::from(column.offset_bits), column.size_bits);
            let Some(id) = id else {
                return Err(Wdc5Error::Truncated {
                    table,
                    what: "inline id",
                    need: u64::from(column.offset_bits) + u64::from(column.size_bits),
                    have: u64::try_from(record.len()).unwrap_or(u64::MAX) * 8,
                });
            };
            ids.push(id);
        }
        let expected = usize::try_from(record_count).unwrap_or(usize::MAX);
        debug_assert_eq!(ids.len(), expected, "one id per record");
        Ok(ids)
    }

    /// Adds one row per copy-table pair whose ids differ and whose source row exists.
    ///
    /// # Arguments
    ///
    /// * `pairs` - `(section, destination id, source id)` of every pair of every clear section.
    fn resolve_copies(&mut self, pairs: &[(usize, u32, u32)]) {
        let mut by_id: HashMap<u32, (usize, usize)> = HashMap::new();
        for (section_index, section) in self.sections.iter().enumerate() {
            for (record, id) in section.ids.iter().enumerate() {
                by_id.entry(*id).or_insert((section_index, record));
            }
        }
        for (_, destination, source) in pairs {
            let has_distinct_ids = destination != source;
            let source_row = by_id.get(source);
            if let (true, Some((section, record))) = (has_distinct_ids, source_row) {
                self.copies.push(CopyRow {
                    section: *section,
                    record: *record,
                    source_id: *source,
                    id: *destination,
                });
            }
        }
    }
}

/// Iterator over the rows of a [`Wdc5`] table.
#[derive(Debug, Clone)]
pub struct RowIter<'t, 'a> {
    table: &'t Wdc5<'a>,
    section: usize,
    record: usize,
    copy: usize,
}

impl<'t, 'a> Iterator for RowIter<'t, 'a> {
    type Item = Row<'t, 'a>;

    /// Returns the next row: clear sections in file order, then copy-table rows.
    ///
    /// # Returns
    ///
    /// The next row, or `None` after the last one.
    fn next(&mut self) -> Option<Self::Item> {
        while let Some(section) = self.table.sections.get(self.section) {
            let id = section.ids.get(self.record).copied();
            if let (false, Some(id)) = (section.keyed, id) {
                let row = Row {
                    table: self.table,
                    section: self.section,
                    record: self.record,
                    id,
                    source_id: id,
                };
                self.record += 1;
                return Some(row);
            }
            self.section += 1;
            self.record = 0;
        }
        let copy = self.table.copies.get(self.copy)?;
        self.copy += 1;
        Some(Row {
            table: self.table,
            section: copy.section,
            record: copy.record,
            id: copy.id,
            source_id: copy.source_id,
        })
    }
}

/// One row of a [`Wdc5`] table; accessors read its columns.
#[derive(Debug, Clone, Copy)]
pub struct Row<'t, 'a> {
    table: &'t Wdc5<'a>,
    section: usize,
    record: usize,
    id: u32,
    source_id: u32,
}

impl<'a> Row<'_, 'a> {
    /// Returns the id of the row.
    ///
    /// # Returns
    ///
    /// The id from the id list or the inline id column; for a copied row, the new id.
    #[must_use]
    pub fn id(&self) -> u32 {
        self.id
    }

    /// Reads a column as an unsigned integer.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    /// * `elem` - Element index; `0` for a scalar column.
    ///
    /// # Returns
    ///
    /// The stored value, zero-extended.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::FieldType`] when the schema does not declare the column `U32` or `InlineId`,
    /// [`Wdc5Error::Index`] when the column, the element or the stored data is out of range, and
    /// [`Wdc5Error::Unsupported`] when the stored width is not readable.
    pub fn u32(&self, field: usize, elem: usize) -> Result<u32, Wdc5Error> {
        let (value, _) = self.stored(field, elem, &[FieldType::U32, FieldType::InlineId])?;
        Ok(value)
    }

    /// Reads a column as a signed integer.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    /// * `elem` - Element index; `0` for a scalar column.
    ///
    /// # Returns
    ///
    /// The stored value, sign-extended at the stored width; zero-extended for a bit-packed column the file does not
    /// flag as signed.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::FieldType`] when the schema does not declare the column `I32`, [`Wdc5Error::Index`] when
    /// the column, the element or the stored data is out of range, and [`Wdc5Error::Unsupported`] when the stored
    /// width is not readable.
    pub fn i32(&self, field: usize, elem: usize) -> Result<i32, Wdc5Error> {
        let (value, width) = self.stored(field, elem, &[FieldType::I32])?;
        let (column, _) = self.locate(field, elem, &[FieldType::I32])?;
        let is_unsigned_bitpacked = matches!(column.kind, StorageKind::Immediate { signed: false });
        if is_unsigned_bitpacked {
            return Ok(i32::from_ne_bytes(value.to_ne_bytes()));
        }
        Ok(sign_extend(value, width))
    }

    /// Reads a column as a float.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    /// * `elem` - Element index; `0` for a scalar column.
    ///
    /// # Returns
    ///
    /// The bit pattern of the stored 32 bits.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::FieldType`] when the schema does not declare the column `F32`, [`Wdc5Error::Index`] when
    /// the column, the element or the stored data is out of range, and [`Wdc5Error::Unsupported`] when the stored
    /// width is not 32 bits.
    pub fn f32(&self, field: usize, elem: usize) -> Result<f32, Wdc5Error> {
        let (value, width) = self.stored(field, elem, &[FieldType::F32])?;
        if width != MAX_FIELD_BITS {
            return Err(Wdc5Error::Unsupported {
                table: self.table.schema.name,
                what: "float width",
            });
        }
        Ok(f32::from_bits(value))
    }

    /// Reads a column as a string.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    /// * `elem` - Element index; `0` for a scalar column.
    ///
    /// # Returns
    ///
    /// The string, empty for offset `0`.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::FieldType`] when the schema does not declare the column `String`,
    /// [`Wdc5Error::Index`] when the column, the element or the stored data is out of range,
    /// [`Wdc5Error::BadString`] when the offset points outside the string block, has no terminator or is not UTF-8,
    /// and [`Wdc5Error::Unsupported`] when the column is not a plain 32-bit offset.
    pub fn str(&self, field: usize, elem: usize) -> Result<&'a str, Wdc5Error> {
        let table = self.table.schema.name;
        let (column, _) = self.locate(field, elem, &[FieldType::String])?;
        let unsupported = Wdc5Error::Unsupported {
            table,
            what: "string storage",
        };
        let is_plain = column.kind == StorageKind::Plain;
        let len = u32::try_from(self.spec_len(field)).unwrap_or(0).max(1);
        let is_offset_wide =
            column.size_bits / len == MAX_FIELD_BITS && column.size_bits % len == 0;
        let is_byte_aligned = column.offset_bits % 8 == 0;
        if !(is_plain && is_offset_wide && is_byte_aligned) {
            return Err(unsupported);
        }
        let (offset, _) = self.stored(field, elem, &[FieldType::String])?;
        if offset == 0 {
            return Ok("");
        }
        let bad_string = Wdc5Error::BadString {
            table,
            id: self.id,
            field: u16::try_from(field).unwrap_or(u16::MAX),
            offset,
        };
        let section = &self.table.sections[self.section];
        let byte_in_record =
            u64::from(column.offset_bits / 8) + u64::try_from(elem).unwrap_or(0) * 4;
        let record_start = (section.first_record + u64::try_from(self.record).unwrap_or(0))
            * u64::try_from(self.table.record_size).unwrap_or(0);
        let address = record_start + byte_in_record + u64::from(offset);
        let Some(relative) = address.checked_sub(self.table.string_base) else {
            return Err(bad_string);
        };
        let text = self.string_at(relative);
        text.ok_or(bad_string)
    }

    /// Finds the string that starts at a position of the concatenated string blocks.
    ///
    /// # Arguments
    ///
    /// * `relative` - Position counted from the start of the first string block.
    ///
    /// # Returns
    ///
    /// The string up to its terminator, or `None` when the position is outside the blocks, has no terminator or the
    /// bytes are not UTF-8.
    fn string_at(&self, relative: u64) -> Option<&'a str> {
        for section in self.table.sections.iter().filter(|section| !section.keyed) {
            let block = &self.table.bytes[section.strings.clone()];
            let block_len = u64::try_from(block.len()).ok()?;
            let in_block =
                relative >= section.string_start && relative - section.string_start < block_len;
            if in_block {
                let start = usize::try_from(relative - section.string_start).ok()?;
                let tail = &block[start..];
                let end = tail.iter().position(|byte| *byte == 0)?;
                return std::str::from_utf8(&tail[..end]).ok();
            }
        }
        None
    }

    /// Returns the declared array length of a column.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    ///
    /// # Returns
    ///
    /// The length, `0` when the column does not exist.
    fn spec_len(&self, field: usize) -> usize {
        self.table
            .schema
            .fields
            .get(field)
            .map_or(0, |spec| usize::from(spec.len))
    }

    /// Finds a column and checks the accessor against the schema.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    /// * `elem` - Element index.
    /// * `accepts` - Declared types the accessor can read; the first one is named in the error.
    ///
    /// # Returns
    ///
    /// The column and its schema entry.
    ///
    /// # Errors
    ///
    /// Returns [`Wdc5Error::Index`] for a missing column or an element past the array length, and
    /// [`Wdc5Error::FieldType`] when the declared type is not accepted.
    fn locate(
        &self,
        field: usize,
        elem: usize,
        accepts: &[FieldType],
    ) -> Result<(&'_ Column<'a>, FieldSpec), Wdc5Error> {
        let table = self.table.schema.name;
        let field_no = u16::try_from(field).unwrap_or(u16::MAX);
        let elem_no = u16::try_from(elem).unwrap_or(u16::MAX);
        let out_of_range = Wdc5Error::Index {
            table,
            field: field_no,
            elem: elem_no,
        };
        let (Some(spec), Some(column)) = (
            self.table.schema.fields.get(field),
            self.table.columns.get(field),
        ) else {
            return Err(out_of_range);
        };
        if !accepts.contains(&spec.ty) {
            return Err(Wdc5Error::FieldType {
                table,
                field: field_no,
                expected: accepts[0],
            });
        }
        if elem >= usize::from(spec.len) {
            return Err(out_of_range);
        }
        Ok((column, *spec))
    }

    /// Reads the stored bits of one element.
    ///
    /// # Arguments
    ///
    /// * `field` - Column index in the schema.
    /// * `elem` - Element index.
    /// * `accepts` - Declared types the calling accessor can read.
    ///
    /// # Returns
    ///
    /// The value, zero-extended, and the width in bits it was stored with.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`Self::locate`], [`Wdc5Error::Index`] when the record, the pallet or the element is out
    /// of range, and [`Wdc5Error::Unsupported`] when the stored width is zero for a plain column or above 32 bits.
    fn stored(
        &self,
        field: usize,
        elem: usize,
        accepts: &[FieldType],
    ) -> Result<(u32, u32), Wdc5Error> {
        let table = self.table.schema.name;
        let (column, spec) = self.locate(field, elem, accepts)?;
        let out_of_range = Wdc5Error::Index {
            table,
            field: u16::try_from(field).unwrap_or(u16::MAX),
            elem: u16::try_from(elem).unwrap_or(u16::MAX),
        };
        let unsupported = |what| Wdc5Error::Unsupported { table, what };
        let record = self.record_bytes().ok_or_else(|| out_of_range.clone())?;
        let offset_bits = u64::from(column.offset_bits);
        match column.kind {
            StorageKind::Plain => {
                let len = u32::from(spec.len);
                let divides = len > 0 && column.size_bits % len == 0;
                let width = column.size_bits.checked_div(len).unwrap_or(0);
                if !divides || width == 0 || width > MAX_FIELD_BITS {
                    return Err(unsupported("field width"));
                }
                let at = offset_bits + u64::try_from(elem).unwrap_or(0) * u64::from(width);
                let value = read_bits(record, at, width).ok_or(out_of_range)?;
                Ok((value, width))
            }
            StorageKind::Immediate { .. } | StorageKind::SignedImmediate => {
                if elem != 0 {
                    return Err(out_of_range);
                }
                if column.size_bits > MAX_FIELD_BITS {
                    return Err(unsupported("field width"));
                }
                let value = read_bits(record, offset_bits, column.size_bits).ok_or(out_of_range)?;
                Ok((value, column.size_bits))
            }
            StorageKind::Common { default } => {
                if elem != 0 {
                    return Err(out_of_range);
                }
                let value = column
                    .common
                    .get(&self.source_id)
                    .copied()
                    .unwrap_or(default);
                Ok((value, MAX_FIELD_BITS))
            }
            StorageKind::Pallet => {
                if elem != 0 {
                    return Err(out_of_range);
                }
                let index =
                    Self::pallet_index(column, record).ok_or_else(|| out_of_range.clone())?;
                let value = pallet_entry(column.pallet, index, 0).ok_or(out_of_range)?;
                Ok((value, MAX_FIELD_BITS))
            }
            StorageKind::PalletArray { cardinality } => {
                let elem_in_entry = u64::try_from(elem).unwrap_or(u64::MAX);
                if elem_in_entry >= u64::from(cardinality) {
                    return Err(out_of_range);
                }
                let index =
                    Self::pallet_index(column, record).ok_or_else(|| out_of_range.clone())?;
                let slot = index * u64::from(cardinality) + elem_in_entry;
                let value = pallet_entry(column.pallet, slot, 0).ok_or(out_of_range)?;
                Ok((value, MAX_FIELD_BITS))
            }
        }
    }

    /// Reads the pallet index a record stores for a column.
    ///
    /// # Arguments
    ///
    /// * `column` - The pallet or pallet-array column.
    /// * `record` - The record bytes.
    ///
    /// # Returns
    ///
    /// The index, or `None` when the bits are outside the record or wider than 32.
    fn pallet_index(column: &Column<'_>, record: &[u8]) -> Option<u64> {
        let index = read_bits(record, u64::from(column.offset_bits), column.size_bits)?;
        Some(u64::from(index))
    }

    /// Returns the bytes of the record this row reads.
    ///
    /// # Returns
    ///
    /// The record, or `None` when it lies outside the section.
    fn record_bytes(&self) -> Option<&'a [u8]> {
        let section = self.table.sections.get(self.section)?;
        let size = self.table.record_size;
        let start = section
            .records
            .start
            .checked_add(self.record.checked_mul(size)?)?;
        let end = start.checked_add(size)?;
        let within_section = end <= section.records.end;
        if within_section {
            self.table.bytes.get(start..end)
        } else {
            None
        }
    }
}

/// Reads the fixed header after checking magic and length.
///
/// # Arguments
///
/// * `bytes` - The file bytes.
/// * `table` - Table name for errors.
///
/// # Returns
///
/// The counters the reader keeps.
///
/// # Errors
///
/// Returns [`Wdc5Error::Truncated`] when the file is shorter than the header and [`Wdc5Error::BadMagic`] when it does
/// not start with `WDC5`.
fn read_header(bytes: &[u8], table: &'static str) -> Result<Header, Wdc5Error> {
    let truncated = Wdc5Error::Truncated {
        table,
        what: "header",
        need: WDC5_HEADER_BYTES as u64,
        have: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
    };
    let Some(magic) = bytes.get(..4) else {
        return Err(truncated);
    };
    if magic != WDC5_MAGIC {
        return Err(Wdc5Error::BadMagic {
            found: [magic[0], magic[1], magic[2], magic[3]],
        });
    }
    if bytes.len() < WDC5_HEADER_BYTES {
        return Err(truncated);
    }
    Ok(Header {
        record_count: u32_at(bytes, 136),
        field_count: u32_at(bytes, 140),
        record_size: u32_at(bytes, 144),
        layout_hash: u32_at(bytes, 156),
        flags: u16_at(bytes, 172),
        id_index: u16_at(bytes, 174),
        total_field_count: u32_at(bytes, 176),
        field_storage_info_size: u32_at(bytes, 188),
        common_data_size: u32_at(bytes, 192),
        pallet_data_size: u32_at(bytes, 196),
        section_count: u32_at(bytes, 200),
    })
}

/// Checks the header field counts against each other and against the schema.
///
/// # Arguments
///
/// * `header` - The file header.
/// * `schema` - The expected layout.
///
/// # Errors
///
/// Returns [`Wdc5Error::FieldCountMismatch`] when `total_field_count`, `field_count` and the schema column count are
/// not all equal.
fn check_field_counts(header: &Header, schema: &'static TableSchema) -> Result<(), Wdc5Error> {
    let schema_count = u32::try_from(schema.fields.len()).unwrap_or(u32::MAX);
    let counts_agree =
        header.total_field_count == header.field_count && header.field_count == schema_count;
    if counts_agree {
        Ok(())
    } else {
        Err(Wdc5Error::FieldCountMismatch {
            table: schema.name,
            field_count: header.field_count,
            total_field_count: header.total_field_count,
            schema: schema_count,
        })
    }
}

/// Reads every section header.
///
/// # Arguments
///
/// * `block` - The section header block; its length is a multiple of 40.
///
/// # Returns
///
/// The headers in file order.
fn read_sections(block: &[u8]) -> Vec<RawSection> {
    block
        .chunks_exact(SECTION_HEADER_BYTES)
        .map(|entry| RawSection {
            tact_key_hash: u64_at(entry, 0),
            file_offset: u32_at(entry, 8),
            record_count: u32_at(entry, 12),
            string_table_size: u32_at(entry, 16),
            id_list_size: u32_at(entry, 24),
            relationship_data_size: u32_at(entry, 28),
            copy_table_count: u32_at(entry, 36),
        })
        .collect()
}

/// Builds the columns from the field storage info and cuts the pallet and common blocks among them.
///
/// # Arguments
///
/// * `storage` - The field storage info block.
/// * `pallet_block` - The pallet block.
/// * `common_block` - The common block.
/// * `header` - The file header.
/// * `schema` - The expected layout.
///
/// # Returns
///
/// One column per storage info entry.
///
/// # Errors
///
/// Returns [`Wdc5Error::Unsupported`] for a size that is not a whole number of entries, an unknown storage type or a
/// pallet or common block whose size differs from the sum of its columns, [`Wdc5Error::FieldCountMismatch`] when the
/// entry count differs from the field count, [`Wdc5Error::Truncated`] when a column reads past its block, and
/// [`Wdc5Error::AmbiguousPalletOrder`] for a pallet-array column before a pallet column.
fn build_columns<'a>(
    storage: &[u8],
    pallet_block: &'a [u8],
    common_block: &[u8],
    header: &Header,
    schema: &'static TableSchema,
) -> Result<Vec<Column<'a>>, Wdc5Error> {
    let table = schema.name;
    let unsupported = |what| Wdc5Error::Unsupported { table, what };
    if storage.len() % FIELD_STORAGE_INFO_BYTES != 0 {
        return Err(unsupported("field storage info size"));
    }
    let entry_count = storage.len() / FIELD_STORAGE_INFO_BYTES;
    if u32::try_from(entry_count).ok() != Some(header.field_count) {
        return Err(Wdc5Error::FieldCountMismatch {
            table,
            field_count: header.field_count,
            total_field_count: header.total_field_count,
            schema: u32::try_from(entry_count).unwrap_or(u32::MAX),
        });
    }
    let mut columns = Vec::with_capacity(entry_count);
    let mut pallet_cursor = 0usize;
    let mut common_cursor = 0usize;
    let mut first_array_column: Option<u16> = None;
    for (index, entry) in storage.chunks_exact(FIELD_STORAGE_INFO_BYTES).enumerate() {
        let column_no = u16::try_from(index).unwrap_or(u16::MAX);
        let additional = usize::try_from(u32_at(entry, 4)).unwrap_or(usize::MAX);
        let (first, third) = (u32_at(entry, 12), u32_at(entry, 20));
        let kind = match u32_at(entry, 8) {
            0 => StorageKind::Plain,
            1 => StorageKind::Immediate {
                signed: third & 1 != 0,
            },
            2 => StorageKind::Common { default: first },
            3 => StorageKind::Pallet,
            4 => StorageKind::PalletArray { cardinality: third },
            5 => StorageKind::SignedImmediate,
            _ => return Err(unsupported("storage type")),
        };
        let mut pallet: &[u8] = &[];
        let mut common = HashMap::new();
        match kind {
            StorageKind::Pallet | StorageKind::PalletArray { .. } => {
                if matches!(kind, StorageKind::PalletArray { .. }) {
                    first_array_column.get_or_insert(column_no);
                } else if let Some(array_column) = first_array_column {
                    if !schema.pallet_column_order_proven {
                        return Err(Wdc5Error::AmbiguousPalletOrder {
                            table,
                            column: array_column,
                        });
                    }
                }
                pallet = cut_block(
                    pallet_block,
                    &mut pallet_cursor,
                    additional,
                    table,
                    "pallet block",
                )?;
            }
            StorageKind::Common { .. } => {
                let slice = cut_block(
                    common_block,
                    &mut common_cursor,
                    additional,
                    table,
                    "common block",
                )?;
                if slice.len() % PAIR_BYTES != 0 {
                    return Err(unsupported("common block size"));
                }
                for pair in slice.chunks_exact(PAIR_BYTES) {
                    common.entry(u32_at(pair, 0)).or_insert(u32_at(pair, 4));
                }
            }
            _ => {}
        }
        columns.push(Column {
            offset_bits: u32::from(u16_at(entry, 0)),
            size_bits: u32::from(u16_at(entry, 2)),
            kind,
            pallet,
            common,
        });
    }
    if pallet_cursor != pallet_block.len() {
        return Err(unsupported("pallet block size"));
    }
    if common_cursor != common_block.len() {
        return Err(unsupported("common block size"));
    }
    debug_assert_eq!(
        header.pallet_data_size as usize,
        pallet_block.len(),
        "the pallet block was cut to the header size"
    );
    debug_assert_eq!(
        header.common_data_size as usize,
        common_block.len(),
        "the common block was cut to the header size"
    );
    Ok(columns)
}

/// Cuts the next `len` bytes out of a pallet or common block.
///
/// # Arguments
///
/// * `block` - The whole block.
/// * `cursor` - Position of the next byte in the block; moved past the cut.
/// * `len` - Number of bytes to cut.
/// * `table` - Table name for errors.
/// * `what` - Name of the block for errors.
///
/// # Returns
///
/// The cut bytes.
///
/// # Errors
///
/// Returns [`Wdc5Error::Truncated`] when the block has fewer than `len` bytes left.
fn cut_block<'a>(
    block: &'a [u8],
    cursor: &mut usize,
    len: usize,
    table: &'static str,
    what: &'static str,
) -> Result<&'a [u8], Wdc5Error> {
    let end = cursor.saturating_add(len);
    let Some(slice) = block.get(*cursor..end) else {
        return Err(Wdc5Error::Truncated {
            table,
            what,
            need: u64::try_from(end).unwrap_or(u64::MAX),
            have: u64::try_from(block.len()).unwrap_or(u64::MAX),
        });
    };
    *cursor = end;
    Ok(slice)
}

/// Takes the next `len` bytes of the file after checking they exist.
///
/// # Arguments
///
/// * `bytes` - The file bytes.
/// * `cursor` - Position of the next byte; moved past the taken range.
/// * `len` - Number of bytes to take.
/// * `table` - Table name for errors.
/// * `what` - Name of the block for errors.
///
/// # Returns
///
/// The byte range taken.
///
/// # Errors
///
/// Returns [`Wdc5Error::Truncated`] when the range runs past the end of the file.
fn take(
    bytes: &[u8],
    cursor: &mut u64,
    len: u64,
    table: &'static str,
    what: &'static str,
) -> Result<Range<usize>, Wdc5Error> {
    let have = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let start = *cursor;
    let end = start.saturating_add(len);
    if end > have {
        return Err(Wdc5Error::Truncated {
            table,
            what,
            need: end,
            have,
        });
    }
    *cursor = end;
    let start_index = usize::try_from(start).unwrap_or(usize::MAX);
    let end_index = usize::try_from(end).unwrap_or(usize::MAX);
    Ok(start_index..end_index)
}

/// Reads one entry of a pallet block.
///
/// # Arguments
///
/// * `pallet` - The pallet bytes of a column.
/// * `slot` - Index of the `u32` entry.
/// * `extra` - Entries to skip after `slot`.
///
/// # Returns
///
/// The entry, or `None` when it lies outside the block.
fn pallet_entry(pallet: &[u8], slot: u64, extra: u64) -> Option<u32> {
    let at = usize::try_from(slot.checked_add(extra)?.checked_mul(4)?).ok()?;
    let bytes = pallet.get(at..at.checked_add(4)?)?;
    Some(u32_at(bytes, 0))
}

/// Extracts a little-endian bit field from a record.
///
/// # Arguments
///
/// * `record` - The record bytes.
/// * `bit_offset` - Bit position of the field, counted from bit 0 of the first byte.
/// * `width` - Width in bits; at most 32.
///
/// # Returns
///
/// The value, zero-extended; `None` when the field lies outside the record or is wider than 32 bits.
fn read_bits(record: &[u8], bit_offset: u64, width: u32) -> Option<u32> {
    if width > MAX_FIELD_BITS {
        return None;
    }
    if width == 0 {
        return Some(0);
    }
    let end_bit = bit_offset.checked_add(u64::from(width))?;
    let first_byte = usize::try_from(bit_offset / 8).ok()?;
    let last_byte = usize::try_from(end_bit.div_ceil(8)).ok()?;
    let window = record.get(first_byte..last_byte)?;
    let mut accumulated: u64 = 0;
    for (position, byte) in window.iter().enumerate() {
        accumulated |= u64::from(*byte) << (8 * position);
    }
    let shifted = accumulated >> (bit_offset % 8);
    let mask = (1u64 << width) - 1;
    u32::try_from(shifted & mask).ok()
}

/// Sign-extends a stored value.
///
/// # Arguments
///
/// * `value` - The zero-extended stored value.
/// * `width` - Width in bits it was stored with.
///
/// # Returns
///
/// The value as a signed integer; `0` for a zero width.
fn sign_extend(value: u32, width: u32) -> i32 {
    if width == 0 {
        return 0;
    }
    if width >= MAX_FIELD_BITS {
        return i32::from_ne_bytes(value.to_ne_bytes());
    }
    let shift = MAX_FIELD_BITS - width;
    i32::from_ne_bytes((value << shift).to_ne_bytes()) >> shift
}

/// Reads a little-endian `u16`; `0` when the bytes are missing.
///
/// # Arguments
///
/// * `bytes` - The bytes to read from.
/// * `at` - Byte offset.
///
/// # Returns
///
/// The value.
fn u16_at(bytes: &[u8], at: usize) -> u16 {
    let mut buffer = [0u8; 2];
    if let Some(slice) = bytes.get(at..at + 2) {
        buffer.copy_from_slice(slice);
    }
    u16::from_le_bytes(buffer)
}

/// Reads a little-endian `u32`; `0` when the bytes are missing.
///
/// # Arguments
///
/// * `bytes` - The bytes to read from.
/// * `at` - Byte offset.
///
/// # Returns
///
/// The value.
fn u32_at(bytes: &[u8], at: usize) -> u32 {
    let mut buffer = [0u8; 4];
    if let Some(slice) = bytes.get(at..at + 4) {
        buffer.copy_from_slice(slice);
    }
    u32::from_le_bytes(buffer)
}

/// Reads a little-endian `u64`; `0` when the bytes are missing.
///
/// # Arguments
///
/// * `bytes` - The bytes to read from.
/// * `at` - Byte offset.
///
/// # Returns
///
/// The value.
fn u64_at(bytes: &[u8], at: usize) -> u64 {
    let mut buffer = [0u8; 8];
    if let Some(slice) = bytes.get(at..at + 8) {
        buffer.copy_from_slice(slice);
    }
    u64::from_le_bytes(buffer)
}

/// Synthetic WDC5 writer shared by the tests of this module and of `db2_tables`.
#[cfg(test)]
pub(crate) mod test_support {
    use super::{WDC5_HEADER_BYTES, WDC5_MAGIC};

    /// Value of one cell of a synthetic row.
    #[derive(Debug, Clone, PartialEq)]
    pub(crate) enum Val {
        /// A number stored as is; in a string column, a raw offset.
        N(u32),
        /// A string; the builder puts it in the string block and stores the offset.
        S(String),
        /// Raw string bytes, for text that is not UTF-8.
        B(Vec<u8>),
    }

    /// Shorthand for [`Val::N`].
    ///
    /// # Arguments
    ///
    /// * `value` - The number.
    ///
    /// # Returns
    ///
    /// The cell value.
    pub(crate) fn n(value: u32) -> Val {
        Val::N(value)
    }

    /// Shorthand for [`Val::S`].
    ///
    /// # Arguments
    ///
    /// * `text` - The string.
    ///
    /// # Returns
    ///
    /// The cell value.
    pub(crate) fn s(text: &str) -> Val {
        Val::S(text.to_owned())
    }

    /// Wraps numbers as the elements of one cell.
    ///
    /// # Arguments
    ///
    /// * `values` - The elements.
    ///
    /// # Returns
    ///
    /// One cell.
    pub(crate) fn nums(values: &[u32]) -> Vec<Val> {
        values.iter().map(|value| Val::N(*value)).collect()
    }

    /// How the builder stores one column.
    #[derive(Debug, Clone, Copy)]
    pub(crate) enum ColKind {
        /// Fixed width per element, byte aligned.
        Plain {
            /// Bits of one element.
            bits: u32,
        },
        /// Bit-packed integer.
        Immediate {
            /// Width in bits.
            bits: u32,
            /// Value of the signed flag.
            signed: bool,
        },
        /// Bit-packed integer with storage type 5.
        SignedImmediate {
            /// Width in bits.
            bits: u32,
        },
        /// Common data with a default.
        Common {
            /// Value of the rows without a pair.
            default: u32,
        },
        /// Index into a pallet of single values.
        Pallet {
            /// Width of the index in bits.
            index_bits: u32,
        },
        /// Index into a pallet of arrays.
        PalletArray {
            /// Width of the index in bits.
            index_bits: u32,
            /// Elements of each pallet entry.
            cardinality: u32,
        },
    }

    /// One column of a synthetic table.
    #[derive(Debug, Clone, Copy)]
    pub(crate) struct Col {
        /// Storage of the column.
        pub(crate) kind: ColKind,
        /// Array length.
        pub(crate) len: usize,
    }

    /// One row of a synthetic table.
    #[derive(Debug, Clone)]
    pub(crate) struct RowSpec {
        /// Row id; written to the id list or to the inline id column.
        pub(crate) id: u32,
        /// One cell per column, each with `len` elements.
        pub(crate) cells: Vec<Vec<Val>>,
    }

    /// One section of a synthetic table.
    #[derive(Debug, Clone)]
    enum SectionSpec {
        Clear {
            rows: Vec<RowSpec>,
            copies: Vec<(u32, u32)>,
            relationship_bytes: usize,
        },
        Encrypted {
            key_hash: u64,
            ids: Vec<u32>,
        },
    }

    /// Writes valid WDC5 bytes from a column list and rows.
    #[derive(Debug, Clone)]
    pub(crate) struct Wdc5Builder {
        layout_hash: u32,
        id_list: bool,
        inline_id: Option<usize>,
        columns: Vec<Col>,
        sections: Vec<SectionSpec>,
    }

    /// Bit position and width of every column, and the record size in bytes.
    struct Layout {
        positions: Vec<(u32, u32)>,
        record_size: u32,
    }

    impl Wdc5Builder {
        /// Starts a builder with no columns and no sections.
        ///
        /// # Arguments
        ///
        /// * `layout_hash` - Layout hash written to the header.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn new(layout_hash: u32) -> Self {
            Self {
                layout_hash,
                id_list: false,
                inline_id: None,
                columns: Vec::new(),
                sections: Vec::new(),
            }
        }

        /// Makes every clear section carry an id list.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn with_id_list(mut self) -> Self {
            self.id_list = true;
            self
        }

        /// Names the column that stores the row id inline.
        ///
        /// # Arguments
        ///
        /// * `column` - Column index.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn inline_id(mut self, column: usize) -> Self {
            self.inline_id = Some(column);
            self
        }

        /// Appends a column.
        ///
        /// # Arguments
        ///
        /// * `kind` - Storage of the column.
        /// * `len` - Array length.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn column(mut self, kind: ColKind, len: usize) -> Self {
            self.columns.push(Col { kind, len });
            self
        }

        /// Replaces the storage of a column that was added before.
        ///
        /// # Arguments
        ///
        /// * `column` - Column index.
        /// * `kind` - New storage.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn with_kind(mut self, column: usize, kind: ColKind) -> Self {
            self.columns[column].kind = kind;
            self
        }

        /// Appends a clear section.
        ///
        /// # Arguments
        ///
        /// * `rows` - The rows of the section.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn clear_section(self, rows: Vec<RowSpec>) -> Self {
            self.clear_section_with(rows, Vec::new(), 0)
        }

        /// Appends a clear section with a copy table and relationship data.
        ///
        /// # Arguments
        ///
        /// * `rows` - The rows of the section.
        /// * `copies` - `(destination id, source id)` pairs.
        /// * `relationship_bytes` - Size of the relationship block that follows the copy table.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn clear_section_with(
            mut self,
            rows: Vec<RowSpec>,
            copies: Vec<(u32, u32)>,
            relationship_bytes: usize,
        ) -> Self {
            self.sections.push(SectionSpec::Clear {
                rows,
                copies,
                relationship_bytes,
            });
            self
        }

        /// Appends an encrypted section whose records are opaque.
        ///
        /// # Arguments
        ///
        /// * `key_hash` - Non-zero key hash.
        /// * `ids` - Ids the header lists for the section; one record per id.
        ///
        /// # Returns
        ///
        /// The builder.
        pub(crate) fn encrypted_section(mut self, key_hash: u64, ids: Vec<u32>) -> Self {
            self.sections.push(SectionSpec::Encrypted { key_hash, ids });
            self
        }

        /// Places the columns in the record.
        ///
        /// # Returns
        ///
        /// Position and width of every column, and the record size.
        fn layout(&self) -> Layout {
            let mut cursor = 0u32;
            let mut positions = Vec::new();
            for col in &self.columns {
                let len = u32::try_from(col.len).unwrap();
                let (offset, size) = match col.kind {
                    ColKind::Plain { bits } => (cursor.next_multiple_of(8), bits * len),
                    ColKind::Immediate { bits, .. } | ColKind::SignedImmediate { bits } => {
                        (cursor, bits)
                    }
                    ColKind::Common { .. } => (cursor, 0),
                    ColKind::Pallet { index_bits } | ColKind::PalletArray { index_bits, .. } => {
                        (cursor, index_bits)
                    }
                };
                cursor = offset + size;
                positions.push((offset, size));
            }
            Layout {
                positions,
                record_size: cursor.div_ceil(8),
            }
        }

        /// Collects the pallet entries of every column, deduplicated in order of first use.
        ///
        /// # Returns
        ///
        /// One list of entries per column; empty for columns without a pallet.
        fn pallets(&self) -> Vec<Vec<Vec<u32>>> {
            let mut pallets = vec![Vec::new(); self.columns.len()];
            for (index, col) in self.columns.iter().enumerate() {
                let is_pallet = matches!(
                    col.kind,
                    ColKind::Pallet { .. } | ColKind::PalletArray { .. }
                );
                if !is_pallet {
                    continue;
                }
                for row in self.clear_rows() {
                    let entry = numbers(&row.cells[index]);
                    if !pallets[index].contains(&entry) {
                        pallets[index].push(entry);
                    }
                }
            }
            pallets
        }

        /// Lists the rows of every clear section in order.
        ///
        /// # Returns
        ///
        /// The rows.
        fn clear_rows(&self) -> impl Iterator<Item = &RowSpec> {
            self.sections.iter().flat_map(|section| match section {
                SectionSpec::Clear { rows, .. } => rows.as_slice(),
                SectionSpec::Encrypted { .. } => &[],
            })
        }

        /// Collects the common-data pairs of every column.
        ///
        /// # Returns
        ///
        /// One list of `(id, value)` pairs per column; empty for other columns.
        fn commons(&self) -> Vec<Vec<(u32, u32)>> {
            let mut commons = vec![Vec::new(); self.columns.len()];
            for (index, col) in self.columns.iter().enumerate() {
                let ColKind::Common { default } = col.kind else {
                    continue;
                };
                for row in self.clear_rows() {
                    let value = numbers(&row.cells[index])[0];
                    if value != default {
                        commons[index].push((row.id, value));
                    }
                }
            }
            commons
        }

        /// Writes the file.
        ///
        /// # Returns
        ///
        /// The WDC5 bytes.
        pub(crate) fn build(&self) -> Vec<u8> {
            let layout = self.layout();
            let pallets = self.pallets();
            let commons = self.commons();
            let (pallet_block, common_block) = Self::side_blocks(&pallets, &commons);
            let section_bytes = self.section_bytes(&layout, &pallets);

            let column_count = self.columns.len();
            let keyed_ids: Vec<&Vec<u32>> = self
                .sections
                .iter()
                .filter_map(|section| match section {
                    SectionSpec::Encrypted { ids, .. } => Some(ids),
                    SectionSpec::Clear { .. } => None,
                })
                .collect();
            let keyed_bytes: usize = keyed_ids.iter().map(|ids| 4 + 4 * ids.len()).sum();
            let fixed_len = WDC5_HEADER_BYTES
                + 40 * self.sections.len()
                + 4 * column_count
                + 24 * column_count
                + pallet_block.len()
                + common_block.len()
                + keyed_bytes;

            let mut out = header_bytes(self, &layout, &pallet_block, &common_block);
            let mut offset = u32::try_from(fixed_len).unwrap();
            for (section, data) in self.sections.iter().zip(&section_bytes) {
                out.extend_from_slice(&section_header(section, data, offset, self.id_list));
                offset += u32::try_from(data.bytes.len()).unwrap();
            }
            for (index, position) in layout.positions.iter().enumerate() {
                let size = i16::try_from(32 - position.1.min(32)).unwrap();
                out.extend_from_slice(&size.to_le_bytes());
                out.extend_from_slice(&u16::try_from(position.0 / 8).unwrap().to_le_bytes());
                assert!(index < column_count);
            }
            for (index, col) in self.columns.iter().enumerate() {
                out.extend_from_slice(&Self::storage_info(index, col, &layout, &pallets, &commons));
            }
            out.extend_from_slice(&pallet_block);
            out.extend_from_slice(&common_block);
            for ids in keyed_ids {
                out.extend_from_slice(&u32::try_from(ids.len()).unwrap().to_le_bytes());
                for id in ids {
                    out.extend_from_slice(&id.to_le_bytes());
                }
            }
            assert_eq!(out.len(), fixed_len, "header blocks have the planned size");
            for data in &section_bytes {
                out.extend_from_slice(&data.bytes);
            }
            out
        }

        /// Writes one 24-byte field storage info entry.
        ///
        /// # Arguments
        ///
        /// * `index` - Column index.
        /// * `col` - The column.
        /// * `layout` - Column positions.
        /// * `pallets` - Pallet entries per column.
        /// * `commons` - Common pairs per column.
        ///
        /// # Returns
        ///
        /// The 24 bytes.
        fn storage_info(
            index: usize,
            col: &Col,
            layout: &Layout,
            pallets: &[Vec<Vec<u32>>],
            commons: &[Vec<(u32, u32)>],
        ) -> Vec<u8> {
            let (offset, size) = layout.positions[index];
            let (additional, storage_type, values): (usize, u32, [u32; 3]) = match col.kind {
                ColKind::Plain { .. } => (0, 0, [0; 3]),
                ColKind::Immediate { signed, .. } => (0, 1, [offset, size, u32::from(signed)]),
                ColKind::Common { default } => (8 * commons[index].len(), 2, [default, 0, 0]),
                ColKind::Pallet { .. } => (4 * pallets[index].len(), 3, [offset, size, 1]),
                ColKind::PalletArray { cardinality, .. } => (
                    4 * usize::try_from(cardinality).unwrap() * pallets[index].len(),
                    4,
                    [offset, size, cardinality],
                ),
                ColKind::SignedImmediate { .. } => (0, 5, [offset, size, 0]),
            };
            let mut out = Vec::new();
            out.extend_from_slice(&u16::try_from(offset).unwrap().to_le_bytes());
            out.extend_from_slice(&u16::try_from(size).unwrap().to_le_bytes());
            out.extend_from_slice(&u32::try_from(additional).unwrap().to_le_bytes());
            out.extend_from_slice(&storage_type.to_le_bytes());
            for value in values {
                out.extend_from_slice(&value.to_le_bytes());
            }
            out
        }

        /// Writes the pallet block and the common block.
        ///
        /// # Arguments
        ///
        /// * `pallets` - Pallet entries per column.
        /// * `commons` - Common pairs per column.
        ///
        /// # Returns
        ///
        /// The two blocks, each in column order.
        fn side_blocks(
            pallets: &[Vec<Vec<u32>>],
            commons: &[Vec<(u32, u32)>],
        ) -> (Vec<u8>, Vec<u8>) {
            let mut pallet_block = Vec::new();
            for entry in pallets.iter().flatten().flatten() {
                pallet_block.extend_from_slice(&entry.to_le_bytes());
            }
            let mut common_block = Vec::new();
            for (id, value) in commons.iter().flatten() {
                common_block.extend_from_slice(&id.to_le_bytes());
                common_block.extend_from_slice(&value.to_le_bytes());
            }
            (pallet_block, common_block)
        }

        /// Writes the data of every section.
        ///
        /// # Arguments
        ///
        /// * `layout` - Column positions.
        /// * `pallets` - Pallet entries per column.
        ///
        /// # Returns
        ///
        /// The bytes and the sizes of each section.
        fn section_bytes(&self, layout: &Layout, pallets: &[Vec<Vec<u32>>]) -> Vec<SectionData> {
            let record_size = u64::from(layout.record_size);
            let total_records: usize = self
                .sections
                .iter()
                .map(|section| match section {
                    SectionSpec::Clear { rows, .. } => rows.len(),
                    SectionSpec::Encrypted { ids, .. } => ids.len(),
                })
                .sum();
            let string_base = u64::try_from(total_records).unwrap() * record_size;
            let mut first_record = 0u64;
            let mut string_start = 0u64;
            let mut out = Vec::new();
            for section in &self.sections {
                match section {
                    SectionSpec::Clear {
                        rows,
                        copies,
                        relationship_bytes,
                    } => {
                        let mut strings = vec![0u8];
                        let mut bytes = Vec::new();
                        for (position, row) in rows.iter().enumerate() {
                            let start = StringStart {
                                base: string_base + string_start,
                                record_offset: (first_record + u64::try_from(position).unwrap())
                                    * record_size,
                            };
                            bytes.extend_from_slice(&self.record(
                                row,
                                layout,
                                pallets,
                                &mut strings,
                                &start,
                            ));
                        }
                        let record_len = bytes.len();
                        bytes.extend_from_slice(&strings);
                        let id_list_len = if self.id_list { 4 * rows.len() } else { 0 };
                        if self.id_list {
                            for row in rows {
                                bytes.extend_from_slice(&row.id.to_le_bytes());
                            }
                        }
                        for (destination, source) in copies {
                            bytes.extend_from_slice(&destination.to_le_bytes());
                            bytes.extend_from_slice(&source.to_le_bytes());
                        }
                        bytes.extend(std::iter::repeat_n(0xAB, *relationship_bytes));
                        out.push(SectionData {
                            record_count: rows.len(),
                            string_len: strings.len(),
                            id_list_len,
                            copy_count: copies.len(),
                            relationship_len: *relationship_bytes,
                            bytes,
                        });
                        assert_eq!(
                            record_len,
                            rows.len() * usize::try_from(layout.record_size).unwrap()
                        );
                        first_record += u64::try_from(rows.len()).unwrap();
                        string_start += u64::try_from(strings.len()).unwrap();
                    }
                    SectionSpec::Encrypted { ids, .. } => {
                        let len = ids.len() * usize::try_from(layout.record_size).unwrap();
                        out.push(SectionData {
                            record_count: ids.len(),
                            string_len: 0,
                            id_list_len: 0,
                            copy_count: 0,
                            relationship_len: 0,
                            bytes: vec![0xEE; len],
                        });
                        first_record += u64::try_from(ids.len()).unwrap();
                    }
                }
            }
            out
        }

        /// Writes one record.
        ///
        /// # Arguments
        ///
        /// * `row` - The row.
        /// * `layout` - Column positions.
        /// * `pallets` - Pallet entries per column.
        /// * `strings` - String block of the section; strings are appended.
        /// * `start` - Where the section strings and the record start in the table.
        ///
        /// # Returns
        ///
        /// The record bytes.
        fn record(
            &self,
            row: &RowSpec,
            layout: &Layout,
            pallets: &[Vec<Vec<u32>>],
            strings: &mut Vec<u8>,
            start: &StringStart,
        ) -> Vec<u8> {
            let mut record = vec![0u8; usize::try_from(layout.record_size).unwrap()];
            for (index, col) in self.columns.iter().enumerate() {
                let (offset, size) = layout.positions[index];
                if self.inline_id == Some(index) {
                    let width = match col.kind {
                        ColKind::Plain { bits } => bits,
                        _ => size,
                    };
                    put_bits(&mut record, offset, width, row.id);
                    continue;
                }
                match col.kind {
                    ColKind::Plain { bits } => {
                        for (elem, cell) in row.cells[index].iter().enumerate() {
                            let elem_offset = offset + u32::try_from(elem).unwrap() * bits;
                            let value = match cell {
                                Val::N(value) => *value,
                                Val::S(text) => string_offset(
                                    text.as_bytes(),
                                    strings,
                                    start,
                                    u64::from(elem_offset / 8),
                                ),
                                Val::B(bytes) => {
                                    string_offset(bytes, strings, start, u64::from(elem_offset / 8))
                                }
                            };
                            put_bits(&mut record, elem_offset, bits, value);
                        }
                    }
                    ColKind::Immediate { bits, .. } | ColKind::SignedImmediate { bits } => {
                        put_bits(&mut record, offset, bits, numbers(&row.cells[index])[0]);
                    }
                    ColKind::Common { .. } => {}
                    ColKind::Pallet { index_bits } | ColKind::PalletArray { index_bits, .. } => {
                        let entry = numbers(&row.cells[index]);
                        let position = pallets[index].iter().position(|e| *e == entry).unwrap();
                        put_bits(
                            &mut record,
                            offset,
                            index_bits,
                            u32::try_from(position).unwrap(),
                        );
                    }
                }
            }
            record
        }
    }

    /// Bytes and sizes of one section.
    struct SectionData {
        record_count: usize,
        string_len: usize,
        id_list_len: usize,
        copy_count: usize,
        relationship_len: usize,
        bytes: Vec<u8>,
    }

    /// Where a record and the string block of its section sit in the whole table.
    struct StringStart {
        base: u64,
        record_offset: u64,
    }

    /// Reads the numbers of one cell.
    ///
    /// # Arguments
    ///
    /// * `cell` - The elements of a cell.
    ///
    /// # Returns
    ///
    /// The numbers; panics on a string.
    fn numbers(cell: &[Val]) -> Vec<u32> {
        cell.iter()
            .map(|value| match value {
                Val::N(number) => *number,
                other => panic!("expected a number, got {other:?}"),
            })
            .collect()
    }

    /// Appends a string and computes the offset to store.
    ///
    /// # Arguments
    ///
    /// * `text` - The string bytes; empty gives offset 0.
    /// * `strings` - String block of the section.
    /// * `start` - Where the record and the block sit in the table.
    /// * `byte_in_record` - Byte position of the field in its record.
    ///
    /// # Returns
    ///
    /// The value of the field.
    fn string_offset(
        text: &[u8],
        strings: &mut Vec<u8>,
        start: &StringStart,
        byte_in_record: u64,
    ) -> u32 {
        if text.is_empty() {
            return 0;
        }
        let at = u64::try_from(strings.len()).unwrap();
        strings.extend_from_slice(text);
        strings.push(0);
        let address = start.base + at;
        let field_position = start.record_offset + byte_in_record;
        u32::try_from(address - field_position).unwrap()
    }

    /// Writes a bit field into a record.
    ///
    /// # Arguments
    ///
    /// * `record` - The record bytes.
    /// * `offset` - Bit position.
    /// * `width` - Width in bits; higher bits of `value` are dropped.
    /// * `value` - The value.
    fn put_bits(record: &mut [u8], offset: u32, width: u32, value: u32) {
        for bit in 0..width {
            if (value >> bit) & 1 == 1 {
                let at = offset + bit;
                record[usize::try_from(at / 8).unwrap()] |= 1 << (at % 8);
            }
        }
    }

    /// Writes the 204-byte header.
    ///
    /// # Arguments
    ///
    /// * `builder` - The builder.
    /// * `layout` - Column positions.
    /// * `pallet_block` - The pallet block.
    /// * `common_block` - The common block.
    ///
    /// # Returns
    ///
    /// The header bytes.
    fn header_bytes(
        builder: &Wdc5Builder,
        layout: &Layout,
        pallet_block: &[u8],
        common_block: &[u8],
    ) -> Vec<u8> {
        let to_u32 = |value: usize| u32::try_from(value).unwrap();
        let record_count: usize = builder
            .sections
            .iter()
            .map(|section| match section {
                SectionSpec::Clear { rows, .. } => rows.len(),
                SectionSpec::Encrypted { ids, .. } => ids.len(),
            })
            .sum();
        let columns = to_u32(builder.columns.len());
        let flags: u16 = if builder.id_list { 0x4 } else { 0 };
        let mut out = Vec::new();
        out.extend_from_slice(&WDC5_MAGIC);
        out.extend_from_slice(&5u32.to_le_bytes());
        out.extend_from_slice(&[0u8; 128]);
        for value in [
            to_u32(record_count),
            columns,
            layout.record_size,
            0,
            0,
            builder.layout_hash,
            0,
            0,
            0,
        ] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&flags.to_le_bytes());
        let id_index = u16::try_from(builder.inline_id.unwrap_or(0)).unwrap();
        out.extend_from_slice(&id_index.to_le_bytes());
        for value in [
            columns,
            0,
            0,
            columns * 24,
            to_u32(common_block.len()),
            to_u32(pallet_block.len()),
            to_u32(builder.sections.len()),
        ] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        assert_eq!(out.len(), WDC5_HEADER_BYTES);
        out
    }

    /// Writes one 40-byte section header.
    ///
    /// # Arguments
    ///
    /// * `section` - The section.
    /// * `data` - Its bytes and sizes.
    /// * `file_offset` - Where its data starts.
    /// * `id_list` - Whether the table has id lists.
    ///
    /// # Returns
    ///
    /// The header bytes.
    fn section_header(
        section: &SectionSpec,
        data: &SectionData,
        file_offset: u32,
        id_list: bool,
    ) -> Vec<u8> {
        let to_u32 = |value: usize| u32::try_from(value).unwrap();
        let key_hash = match section {
            SectionSpec::Clear { .. } => 0,
            SectionSpec::Encrypted { key_hash, .. } => *key_hash,
        };
        let mut out = key_hash.to_le_bytes().to_vec();
        let id_list_len = if id_list { data.id_list_len } else { 0 };
        for value in [
            file_offset,
            to_u32(data.record_count),
            to_u32(data.string_len),
            0,
            to_u32(id_list_len),
            to_u32(data.relationship_len),
            0,
            to_u32(data.copy_count),
        ] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        assert_eq!(out.len(), 40);
        out
    }
}
#[cfg(test)]
mod tests {
    use super::test_support::{ColKind, RowSpec, Val, Wdc5Builder, n, nums, s};
    use super::{
        FieldSpec, FieldType, TableSchema, WDC5_HEADER_BYTES, Wdc5, Wdc5Error, Wdc5Report,
    };
    use crate::test_fixtures::assert_never_panics;

    const HASH: u32 = 0x1234_5678;

    const OFFSET_FIELD_COUNT: usize = 140;
    const OFFSET_FLAGS: usize = 172;
    const OFFSET_TOTAL_FIELD_COUNT: usize = 176;
    const OFFSET_COMMON_SIZE: usize = 192;
    const OFFSET_PALLET_SIZE: usize = 196;
    const FIRST_SECTION_HEADER: usize = WDC5_HEADER_BYTES;

    const fn spec(name: &'static str, ty: FieldType, len: u16) -> FieldSpec {
        FieldSpec { name, ty, len }
    }

    /// Ten columns, one per storage kind and width the reader supports.
    static RICH: TableSchema = TableSchema {
        name: "Rich",
        file_data_id: 1,
        layout_hashes: &[HASH],
        fields: &[
            spec("Plain", FieldType::U32, 1),
            spec("Narrow", FieldType::U32, 3),
            spec("Immediate", FieldType::U32, 1),
            spec("SignedFlag", FieldType::I32, 1),
            spec("SignedType", FieldType::I32, 1),
            spec("Common", FieldType::U32, 1),
            spec("Pallet", FieldType::U32, 1),
            spec("PalletArray", FieldType::U32, 3),
            spec("Float", FieldType::F32, 1),
            spec("ID", FieldType::InlineId, 1),
        ],
        pallet_column_order_proven: false,
    };

    /// One `u32` column and an id list.
    static ONE: TableSchema = TableSchema {
        name: "One",
        file_data_id: 2,
        layout_hashes: &[HASH],
        fields: &[spec("Value", FieldType::U32, 1)],
        pallet_column_order_proven: false,
    };

    /// One `u32` column and an inline id.
    static INLINE: TableSchema = TableSchema {
        name: "Inline",
        file_data_id: 3,
        layout_hashes: &[HASH],
        fields: &[
            spec("Value", FieldType::U32, 1),
            spec("ID", FieldType::InlineId, 1),
        ],
        pallet_column_order_proven: false,
    };

    /// Two strings and an inline id.
    static TEXT: TableSchema = TableSchema {
        name: "Text",
        file_data_id: 4,
        layout_hashes: &[HASH],
        fields: &[
            spec("Names", FieldType::String, 2),
            spec("ID", FieldType::InlineId, 1),
        ],
        pallet_column_order_proven: false,
    };

    /// A pallet-array column before a pallet column, not proven.
    static ARRAY_FIRST: TableSchema = TableSchema {
        name: "ArrayFirst",
        file_data_id: 5,
        layout_hashes: &[HASH],
        fields: &[
            spec("Array", FieldType::U32, 2),
            spec("Single", FieldType::U32, 1),
        ],
        pallet_column_order_proven: false,
    };

    /// The same columns, with the order proven.
    static ARRAY_FIRST_PROVEN: TableSchema = TableSchema {
        name: "ArrayFirstProven",
        pallet_column_order_proven: true,
        ..ARRAY_FIRST
    };

    fn rich_builder() -> Wdc5Builder {
        Wdc5Builder::new(HASH)
            .column(ColKind::Plain { bits: 32 }, 1)
            .column(ColKind::Plain { bits: 16 }, 3)
            .column(
                ColKind::Immediate {
                    bits: 12,
                    signed: false,
                },
                1,
            )
            .column(
                ColKind::Immediate {
                    bits: 12,
                    signed: true,
                },
                1,
            )
            .column(ColKind::SignedImmediate { bits: 8 }, 1)
            .column(ColKind::Common { default: 7 }, 1)
            .column(ColKind::Pallet { index_bits: 2 }, 1)
            .column(
                ColKind::PalletArray {
                    index_bits: 2,
                    cardinality: 3,
                },
                3,
            )
            .column(ColKind::Plain { bits: 32 }, 1)
            .column(
                ColKind::Immediate {
                    bits: 16,
                    signed: false,
                },
                1,
            )
            .inline_id(9)
    }

    fn rich_row(id: u32, common: u32, pallet: u32, array: [u32; 3]) -> RowSpec {
        RowSpec {
            id,
            cells: vec![
                nums(&[1000 + id]),
                nums(&[1, 2, id]),
                nums(&[4095]),
                nums(&[(-5i32).cast_unsigned()]),
                nums(&[(-3i32).cast_unsigned()]),
                nums(&[common]),
                nums(&[pallet]),
                nums(&array),
                nums(&[1.5f32.to_bits()]),
                nums(&[0]),
            ],
        }
    }

    fn rich_bytes() -> Vec<u8> {
        rich_builder()
            .clear_section(vec![
                rich_row(1, 7, 10, [1, 2, 3]),
                rich_row(2, 99, 20, [4, 5, 6]),
                rich_row(3, 7, 10, [1, 2, 3]),
            ])
            .build()
    }

    fn one_row(id: u32, value: u32) -> RowSpec {
        RowSpec {
            id,
            cells: vec![nums(&[value])],
        }
    }

    fn one_builder() -> Wdc5Builder {
        Wdc5Builder::new(HASH)
            .with_id_list()
            .column(ColKind::Plain { bits: 32 }, 1)
    }

    fn inline_builder() -> Wdc5Builder {
        Wdc5Builder::new(HASH)
            .column(ColKind::Plain { bits: 32 }, 1)
            .column(ColKind::Plain { bits: 32 }, 1)
            .inline_id(1)
    }

    fn inline_row(id: u32, value: u32) -> RowSpec {
        RowSpec {
            id,
            cells: vec![nums(&[value]), nums(&[0])],
        }
    }

    fn text_builder() -> Wdc5Builder {
        Wdc5Builder::new(HASH)
            .column(ColKind::Plain { bits: 32 }, 2)
            .column(ColKind::Plain { bits: 32 }, 1)
            .inline_id(1)
    }

    fn text_row(id: u32, first: Val, second: Val) -> RowSpec {
        RowSpec {
            id,
            cells: vec![vec![first, second], nums(&[0])],
        }
    }

    fn pairs(table: &Wdc5<'_>) -> Vec<(u32, u32)> {
        table
            .rows()
            .map(|row| (row.id(), row.u32(0, 0).unwrap()))
            .collect()
    }

    fn patch(bytes: &mut [u8], at: usize, value: &[u8]) {
        bytes[at..at + value.len()].copy_from_slice(value);
    }

    fn u32_in(bytes: &[u8], at: usize) -> usize {
        usize::try_from(u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())).unwrap()
    }

    #[test]
    fn w1_every_storage_kind_reads_back_through_the_row_accessors() {
        let bytes = rich_bytes();
        let table = Wdc5::parse(&bytes, &RICH).unwrap();
        let rows: Vec<_> = table.rows().collect();
        assert_eq!(rows.len(), 3);
        let first = &rows[0];
        assert_eq!(first.id(), 1);
        assert_eq!(first.u32(0, 0).unwrap(), 1001);
        assert_eq!(first.u32(1, 0).unwrap(), 1);
        assert_eq!(first.u32(1, 1).unwrap(), 2);
        assert_eq!(first.u32(1, 2).unwrap(), 1);
        assert_eq!(first.u32(2, 0).unwrap(), 4095);
        assert_eq!(first.i32(3, 0).unwrap(), -5);
        assert_eq!(first.i32(4, 0).unwrap(), -3);
        assert_eq!(first.u32(5, 0).unwrap(), 7);
        assert_eq!(first.u32(6, 0).unwrap(), 10);
        assert_eq!(first.u32(7, 0).unwrap(), 1);
        assert_eq!(first.u32(7, 2).unwrap(), 3);
        assert_eq!(first.f32(8, 0).unwrap().to_bits(), 1.5f32.to_bits());
        assert_eq!(first.u32(9, 0).unwrap(), 1);
    }

    #[test]
    fn w1_common_data_overrides_the_default_only_for_the_listed_row() {
        let bytes = rich_bytes();
        let table = Wdc5::parse(&bytes, &RICH).unwrap();
        let values: Vec<u32> = table.rows().map(|row| row.u32(5, 0).unwrap()).collect();
        assert_eq!(values, vec![7, 99, 7]);
    }

    #[test]
    fn w1_pallet_and_pallet_array_follow_the_stored_index() {
        let bytes = rich_bytes();
        let table = Wdc5::parse(&bytes, &RICH).unwrap();
        let rows: Vec<_> = table.rows().collect();
        assert_eq!(rows[1].u32(6, 0).unwrap(), 20);
        assert_eq!(rows[2].u32(6, 0).unwrap(), 10);
        assert_eq!(rows[1].u32(7, 0).unwrap(), 4);
        assert_eq!(rows[1].u32(7, 1).unwrap(), 5);
        assert_eq!(rows[1].u32(7, 2).unwrap(), 6);
    }

    #[test]
    fn w1_a_narrow_value_is_zero_extended_by_u32_and_sign_extended_by_i32() {
        let wide = (-1i32).cast_unsigned();
        let row = RowSpec {
            id: 1,
            cells: vec![
                nums(&[0]),
                nums(&[0, 0, 0]),
                nums(&[wide]),
                nums(&[wide]),
                nums(&[wide]),
                nums(&[7]),
                nums(&[10]),
                nums(&[1, 2, 3]),
                nums(&[0]),
                nums(&[0]),
            ],
        };
        let bytes = rich_builder().clear_section(vec![row]).build();
        let table = Wdc5::parse(&bytes, &RICH).unwrap();
        let only = table.rows().next().unwrap();
        assert_eq!(only.u32(2, 0).unwrap(), 4095);
        assert_eq!(only.i32(3, 0).unwrap(), -1);
        assert_eq!(only.i32(4, 0).unwrap(), -1);
    }

    #[test]
    fn w1_an_unsigned_bitpacked_column_read_as_i32_is_not_sign_extended() {
        static UNSIGNED: TableSchema = TableSchema {
            name: "Unsigned",
            file_data_id: 3,
            layout_hashes: &[HASH],
            fields: &[spec("MapID", FieldType::I32, 1)],
            pallet_column_order_proven: false,
        };
        let row = RowSpec {
            id: 1,
            cells: vec![nums(&[2222])],
        };
        let bytes = Wdc5Builder::new(HASH)
            .with_id_list()
            .column(
                ColKind::Immediate {
                    bits: 12,
                    signed: false,
                },
                1,
            )
            .clear_section(vec![row])
            .build();
        let table = Wdc5::parse(&bytes, &UNSIGNED).unwrap();
        let only = table.rows().next().unwrap();
        assert_eq!(only.i32(0, 0).unwrap(), 2222);
    }

    #[test]
    fn w1_accessors_reject_a_wrong_type_and_out_of_range_indices() {
        let bytes = rich_bytes();
        let table = Wdc5::parse(&bytes, &RICH).unwrap();
        let row = table.rows().next().unwrap();
        assert_eq!(
            row.u32(8, 0),
            Err(Wdc5Error::FieldType {
                table: "Rich",
                field: 8,
                expected: FieldType::U32
            })
        );
        assert_eq!(
            row.f32(0, 0),
            Err(Wdc5Error::FieldType {
                table: "Rich",
                field: 0,
                expected: FieldType::F32
            })
        );
        assert_eq!(
            row.i32(0, 0),
            Err(Wdc5Error::FieldType {
                table: "Rich",
                field: 0,
                expected: FieldType::I32
            })
        );
        assert_eq!(
            row.str(0, 0),
            Err(Wdc5Error::FieldType {
                table: "Rich",
                field: 0,
                expected: FieldType::String
            })
        );
        let past_array = Wdc5Error::Index {
            table: "Rich",
            field: 1,
            elem: 3,
        };
        assert_eq!(row.u32(1, 3), Err(past_array));
        let past_scalar = Wdc5Error::Index {
            table: "Rich",
            field: 0,
            elem: 1,
        };
        assert_eq!(row.u32(0, 1), Err(past_scalar));
        let past_columns = Wdc5Error::Index {
            table: "Rich",
            field: 10,
            elem: 0,
        };
        assert_eq!(row.u32(10, 0), Err(past_columns));
    }

    #[test]
    fn w1_a_declared_type_is_checked_only_when_the_column_is_read() {
        let bytes = rich_bytes();
        let table = Wdc5::parse(&bytes, &RICH).unwrap();
        let row = table.rows().next().unwrap();
        assert_eq!(row.u32(0, 0), Ok(1001));
        assert!(row.f32(0, 0).is_err());
    }

    #[test]
    fn w1_a_float_read_of_a_narrow_column_is_refused() {
        static NARROW_FLOAT: TableSchema = TableSchema {
            name: "NarrowFloat",
            file_data_id: 6,
            layout_hashes: &[HASH],
            fields: &[spec("Value", FieldType::F32, 1)],
            pallet_column_order_proven: false,
        };
        let bytes = Wdc5Builder::new(HASH)
            .with_id_list()
            .column(ColKind::Plain { bits: 16 }, 1)
            .clear_section(vec![one_row(1, 5)])
            .build();
        let table = Wdc5::parse(&bytes, &NARROW_FLOAT).unwrap();
        let row = table.rows().next().unwrap();
        assert_eq!(
            row.f32(0, 0),
            Err(Wdc5Error::Unsupported {
                table: "NarrowFloat",
                what: "float width"
            })
        );
    }

    #[test]
    fn w2_strings_of_two_sections_resolve_from_the_field_position() {
        let bytes = text_builder()
            .clear_section(vec![
                text_row(1, s("alpha"), s("")),
                text_row(2, s(""), s("beta")),
            ])
            .clear_section(vec![text_row(3, s("gamma"), s("delta"))])
            .build();
        let table = Wdc5::parse(&bytes, &TEXT).unwrap();
        let rows: Vec<_> = table.rows().collect();
        assert_eq!(rows[0].str(0, 0), Ok("alpha"));
        assert_eq!(rows[0].str(0, 1), Ok(""));
        assert_eq!(rows[1].str(0, 0), Ok(""));
        assert_eq!(rows[1].str(0, 1), Ok("beta"));
        assert_eq!(rows[2].str(0, 0), Ok("gamma"));
        assert_eq!(rows[2].str(0, 1), Ok("delta"));
    }

    #[test]
    fn w2_string_offsets_are_checked_at_the_edges_of_the_block() {
        // Five rows of 12 bytes (two string offsets and the id) put the string block at byte 60.
        // The block is "\0abc\0": "abc" starts at 61, its terminator is at 64 and the block ends at 65.
        // A row's offset is relative to its own field position: row k starts at 12 * k.
        let row = |id: u32, offset: usize| text_row(id, n(u32::try_from(offset).unwrap()), n(0));
        let bytes = text_builder()
            .clear_section(vec![
                row(1, 61),
                row(2, 64 - 12),
                row(3, 65 - 24),
                text_row(4, s("abc"), n(0)),
                row(5, 1),
            ])
            .build();
        let table = Wdc5::parse(&bytes, &TEXT).unwrap();
        let rows: Vec<_> = table.rows().collect();
        assert_eq!(rows[0].str(0, 0), Ok("abc"));
        assert_eq!(rows[1].str(0, 0), Ok(""));
        assert_eq!(
            rows[2].str(0, 0),
            Err(Wdc5Error::BadString {
                table: "Text",
                id: 3,
                field: 0,
                offset: 41
            })
        );
        assert_eq!(rows[3].str(0, 0), Ok("abc"));
        assert_eq!(
            rows[4].str(0, 0),
            Err(Wdc5Error::BadString {
                table: "Text",
                id: 5,
                field: 0,
                offset: 1
            })
        );
    }

    #[test]
    fn w2_an_offset_past_the_block_gives_bad_string_with_the_stored_offset() {
        let bytes = text_builder()
            .clear_section(vec![text_row(9, n(5000), n(0)), text_row(10, s("x"), n(0))])
            .build();
        let table = Wdc5::parse(&bytes, &TEXT).unwrap();
        let row = table.rows().next().unwrap();
        assert_eq!(
            row.str(0, 0),
            Err(Wdc5Error::BadString {
                table: "Text",
                id: 9,
                field: 0,
                offset: 5000
            })
        );
    }

    #[test]
    fn w2_text_that_is_not_utf8_gives_bad_string() {
        let bytes = text_builder()
            .clear_section(vec![text_row(1, Val::B(vec![0xFF, 0xFE]), n(0))])
            .build();
        let table = Wdc5::parse(&bytes, &TEXT).unwrap();
        let row = table.rows().next().unwrap();
        assert!(matches!(
            row.str(0, 0),
            Err(Wdc5Error::BadString { id: 1, .. })
        ));
    }

    #[test]
    fn w2_a_string_without_a_terminator_gives_bad_string() {
        let mut bytes = text_builder()
            .clear_section(vec![text_row(1, s("abc"), n(0))])
            .build();
        // The string block is the last block of the file; its last byte is the terminator.
        let last = bytes.len() - 1;
        bytes[last] = b'x';
        let table = Wdc5::parse(&bytes, &TEXT).unwrap();
        let row = table.rows().next().unwrap();
        assert!(matches!(
            row.str(0, 0),
            Err(Wdc5Error::BadString { id: 1, .. })
        ));
    }

    #[test]
    fn w2_a_string_read_of_a_non_string_storage_is_unsupported() {
        static NUMBER_AS_STRING: TableSchema = TableSchema {
            name: "NumberAsString",
            file_data_id: 7,
            layout_hashes: &[HASH],
            fields: &[spec("Value", FieldType::String, 1)],
            pallet_column_order_proven: false,
        };
        let bytes = Wdc5Builder::new(HASH)
            .with_id_list()
            .column(
                ColKind::Immediate {
                    bits: 32,
                    signed: false,
                },
                1,
            )
            .clear_section(vec![one_row(1, 4)])
            .build();
        let table = Wdc5::parse(&bytes, &NUMBER_AS_STRING).unwrap();
        let row = table.rows().next().unwrap();
        assert_eq!(
            row.str(0, 0),
            Err(Wdc5Error::Unsupported {
                table: "NumberAsString",
                what: "string storage"
            })
        );
    }

    #[test]
    fn w3_an_id_list_gives_the_ids_and_a_copy_table_adds_rows_under_new_ids() {
        let bytes = one_builder()
            .clear_section_with(
                vec![one_row(10, 100), one_row(11, 101)],
                vec![(20, 10), (11, 11), (30, 99)],
                12,
            )
            .clear_section_with(vec![one_row(12, 102)], vec![(21, 12)], 4)
            .build();
        let table = Wdc5::parse(&bytes, &ONE).unwrap();
        assert_eq!(
            pairs(&table),
            vec![(10, 100), (11, 101), (12, 102), (20, 100), (21, 102)]
        );
        let report = table.report();
        assert_eq!(report.copied_rows, 2);
        assert_eq!(report.decoded_rows, 3);
        assert_eq!(report.header_rows, 3);
    }

    #[test]
    fn w3_inline_ids_are_read_from_the_id_column_and_copies_still_apply() {
        let bytes = inline_builder()
            .clear_section_with(vec![inline_row(5, 50), inline_row(6, 60)], vec![(7, 6)], 0)
            .build();
        let table = Wdc5::parse(&bytes, &INLINE).unwrap();
        assert_eq!(pairs(&table), vec![(5, 50), (6, 60), (7, 60)]);
    }

    #[test]
    fn w3_a_copied_row_takes_the_common_value_of_its_source() {
        let bytes = inline_builder()
            .with_kind(0, ColKind::Common { default: 1 })
            .clear_section_with(vec![inline_row(5, 50), inline_row(6, 1)], vec![(7, 5)], 0)
            .build();
        let table = Wdc5::parse(&bytes, &INLINE).unwrap();
        assert_eq!(pairs(&table), vec![(5, 50), (6, 1), (7, 50)]);
    }

    #[test]
    fn w3_an_id_list_that_does_not_match_the_records_is_rejected() {
        let mut bytes = one_builder()
            .clear_section(vec![one_row(1, 1), one_row(2, 2)])
            .build();
        patch(&mut bytes, FIRST_SECTION_HEADER + 24, &4u32.to_le_bytes());
        assert_eq!(
            Wdc5::parse(&bytes, &ONE).unwrap_err(),
            Wdc5Error::IdListMismatch {
                table: "One",
                section: 0
            }
        );
    }

    #[test]
    fn w3_an_id_list_in_a_table_without_the_id_list_flag_is_rejected() {
        let mut bytes = inline_builder()
            .clear_section_with(vec![inline_row(1, 1)], Vec::new(), 8)
            .build();
        // The id list takes four of the eight relationship bytes.
        patch(&mut bytes, FIRST_SECTION_HEADER + 28, &4u32.to_le_bytes());
        patch(&mut bytes, FIRST_SECTION_HEADER + 24, &4u32.to_le_bytes());
        assert_eq!(
            Wdc5::parse(&bytes, &INLINE).unwrap_err(),
            Wdc5Error::IdListMismatch {
                table: "Inline",
                section: 0
            }
        );
    }

    #[test]
    fn w3_relationship_data_that_runs_past_the_file_is_truncation() {
        let mut bytes = one_builder()
            .clear_section_with(vec![one_row(1, 1)], Vec::new(), 8)
            .build();
        bytes.truncate(bytes.len() - 1);
        let error = Wdc5::parse(&bytes, &ONE).unwrap_err();
        assert!(matches!(
            error,
            Wdc5Error::Truncated {
                what: "relationship data",
                ..
            }
        ));
    }

    #[test]
    fn w4_a_trailing_encrypted_section_is_skipped_counted_and_its_ids_listed() {
        let bytes = one_builder()
            .clear_section(vec![one_row(1, 11), one_row(2, 22)])
            .encrypted_section(0xAB, vec![100, 101])
            .encrypted_section(0xCD, vec![200])
            .build();
        let table = Wdc5::parse(&bytes, &ONE).unwrap();
        assert_eq!(pairs(&table), vec![(1, 11), (2, 22)]);
        assert_eq!(
            table.report(),
            Wdc5Report {
                table: "One",
                layout_hash: HASH,
                header_rows: 5,
                decoded_rows: 2,
                copied_rows: 0,
                skipped_encrypted_rows: 3,
                skipped_encrypted_sections: 2,
                skipped_encrypted_ids: vec![100, 101, 200],
            }
        );
    }

    #[test]
    fn w4_a_clear_section_after_an_encrypted_one_is_rejected() {
        let bytes = one_builder()
            .encrypted_section(0xAB, vec![100])
            .clear_section(vec![one_row(1, 11)])
            .build();
        assert_eq!(
            Wdc5::parse(&bytes, &ONE).unwrap_err(),
            Wdc5Error::EncryptedSectionOrder {
                table: "One",
                section: 1
            }
        );
    }

    #[test]
    fn w4_three_encrypted_id_lists_take_196_bytes_before_the_first_section() {
        let ids = |from: u32, count: u32| (from..from + count).collect::<Vec<u32>>();
        let bytes = one_builder()
            .clear_section(vec![one_row(1, 11)])
            .encrypted_section(1, ids(100, 14))
            .encrypted_section(2, ids(200, 16))
            .encrypted_section(3, ids(300, 16))
            .build();
        let first_file_offset = u32_in(&bytes, FIRST_SECTION_HEADER + 8);
        let before_lists = WDC5_HEADER_BYTES + 40 * 4 + 4 + 24;
        assert_eq!(first_file_offset - before_lists, 196);
        assert_eq!(196, 3 * 4 + 46 * 4);
        let table = Wdc5::parse(&bytes, &ONE).unwrap();
        assert_eq!(table.report().skipped_encrypted_ids.len(), 46);
        assert_eq!(table.report().skipped_encrypted_sections, 3);
    }

    #[test]
    fn w4_header_blocks_that_do_not_end_at_the_first_section_are_rejected() {
        let mut bytes = one_builder()
            .clear_section(vec![one_row(1, 11)])
            .encrypted_section(0xAB, vec![100])
            .build();
        let offset = u32_in(&bytes, FIRST_SECTION_HEADER + 8) + 1;
        patch(
            &mut bytes,
            FIRST_SECTION_HEADER + 8,
            &u32::try_from(offset).unwrap().to_le_bytes(),
        );
        assert_eq!(
            Wdc5::parse(&bytes, &ONE).unwrap_err(),
            Wdc5Error::Unsupported {
                table: "One",
                what: "header block layout"
            }
        );
    }

    #[test]
    fn w5_a_header_whose_field_counts_differ_is_rejected() {
        let mut bytes = rich_bytes();
        patch(&mut bytes, OFFSET_TOTAL_FIELD_COUNT, &11u32.to_le_bytes());
        assert_eq!(
            Wdc5::parse(&bytes, &RICH).unwrap_err(),
            Wdc5Error::FieldCountMismatch {
                table: "Rich",
                field_count: 10,
                total_field_count: 11,
                schema: 10
            }
        );
        let mut other = rich_bytes();
        patch(&mut other, OFFSET_FIELD_COUNT, &9u32.to_le_bytes());
        assert!(matches!(
            Wdc5::parse(&other, &RICH),
            Err(Wdc5Error::FieldCountMismatch { field_count: 9, .. })
        ));
    }

    #[test]
    fn w5_a_schema_with_another_column_count_is_rejected() {
        let bytes = rich_bytes();
        assert_eq!(
            Wdc5::parse(&bytes, &ONE).unwrap_err(),
            Wdc5Error::FieldCountMismatch {
                table: "One",
                field_count: 10,
                total_field_count: 10,
                schema: 1
            }
        );
    }

    fn array_first_bytes() -> Vec<u8> {
        Wdc5Builder::new(HASH)
            .with_id_list()
            .column(
                ColKind::PalletArray {
                    index_bits: 2,
                    cardinality: 2,
                },
                2,
            )
            .column(ColKind::Pallet { index_bits: 2 }, 1)
            .clear_section(vec![
                RowSpec {
                    id: 1,
                    cells: vec![nums(&[1, 2]), nums(&[30])],
                },
                RowSpec {
                    id: 2,
                    cells: vec![nums(&[3, 4]), nums(&[40])],
                },
            ])
            .build()
    }

    #[test]
    fn w6_a_pallet_array_before_a_pallet_column_is_ambiguous_unless_proven() {
        let bytes = array_first_bytes();
        assert_eq!(
            Wdc5::parse(&bytes, &ARRAY_FIRST).unwrap_err(),
            Wdc5Error::AmbiguousPalletOrder {
                table: "ArrayFirst",
                column: 0
            }
        );
    }

    #[test]
    fn w6_a_proven_schema_decodes_the_pallets_in_column_order() {
        let bytes = array_first_bytes();
        let table = Wdc5::parse(&bytes, &ARRAY_FIRST_PROVEN).unwrap();
        let rows: Vec<_> = table.rows().collect();
        assert_eq!(rows[1].u32(0, 0), Ok(3));
        assert_eq!(rows[1].u32(0, 1), Ok(4));
        assert_eq!(rows[1].u32(1, 0), Ok(40));
        assert_eq!(rows[0].u32(1, 0), Ok(30));
    }

    #[test]
    fn w7_a_layout_hash_the_schema_does_not_accept_is_rejected() {
        let mut bytes = rich_bytes();
        patch(&mut bytes, 156, &0xDEAD_BEEFu32.to_le_bytes());
        assert_eq!(
            Wdc5::parse(&bytes, &RICH).unwrap_err(),
            Wdc5Error::LayoutMismatch {
                table: "Rich",
                found: 0xDEAD_BEEF
            }
        );
    }

    #[test]
    fn w7_bad_magic_is_rejected() {
        let mut bytes = rich_bytes();
        patch(&mut bytes, 0, b"WDC4");
        assert_eq!(
            Wdc5::parse(&bytes, &RICH).unwrap_err(),
            Wdc5Error::BadMagic { found: *b"WDC4" }
        );
    }

    #[test]
    fn w7_empty_input_and_a_203_byte_header_are_truncated() {
        let bytes = rich_bytes();
        let empty = Wdc5::parse(&[], &RICH).unwrap_err();
        assert!(matches!(
            empty,
            Wdc5Error::Truncated {
                what: "header",
                have: 0,
                ..
            }
        ));
        let short = Wdc5::parse(&bytes[..WDC5_HEADER_BYTES - 1], &RICH).unwrap_err();
        assert!(matches!(
            short,
            Wdc5Error::Truncated {
                what: "header",
                need: 204,
                have: 203,
                ..
            }
        ));
    }

    #[test]
    fn w7_a_file_cut_inside_each_block_reports_that_block() {
        let bytes = rich_bytes();
        let pallet_len = u32_in(&bytes, OFFSET_PALLET_SIZE);
        let common_len = u32_in(&bytes, OFFSET_COMMON_SIZE);
        assert!(pallet_len > 0 && common_len > 0);
        let pallet_start = WDC5_HEADER_BYTES + 40 + 4 * 10 + 24 * 10;
        let cases = [
            (WDC5_HEADER_BYTES + 10, "section headers"),
            (WDC5_HEADER_BYTES + 40 + 4, "field meta"),
            (WDC5_HEADER_BYTES + 40 + 40 + 24, "field storage info"),
            (pallet_start + 1, "pallet block"),
            (pallet_start + pallet_len + 1, "common block"),
        ];
        for (cut, what) in cases {
            let error = Wdc5::parse(&bytes[..cut], &RICH).unwrap_err();
            assert!(
                matches!(error, Wdc5Error::Truncated { what: found, .. } if found == what),
                "cut at {cut}: expected {what}, got {error:?}"
            );
        }
    }

    #[test]
    fn w7_records_cut_short_are_truncated() {
        let bytes = rich_bytes();
        let first_offset = u32_in(&bytes, FIRST_SECTION_HEADER + 8);
        let error = Wdc5::parse(&bytes[..=first_offset], &RICH).unwrap_err();
        assert!(matches!(
            error,
            Wdc5Error::Truncated {
                what: "records",
                ..
            }
        ));
    }

    #[test]
    fn w7_the_sparse_flag_is_unsupported() {
        let mut bytes = rich_bytes();
        patch(&mut bytes, OFFSET_FLAGS, &1u16.to_le_bytes());
        assert_eq!(
            Wdc5::parse(&bytes, &RICH).unwrap_err(),
            Wdc5Error::Unsupported {
                table: "Rich",
                what: "sparse"
            }
        );
    }

    #[test]
    fn w7_an_unknown_storage_type_is_unsupported() {
        let mut bytes = rich_bytes();
        // Storage info of column 0 starts after the header, one section header and ten field meta entries.
        let storage_start = WDC5_HEADER_BYTES + 40 + 4 * 10;
        patch(&mut bytes, storage_start + 8, &9u32.to_le_bytes());
        assert_eq!(
            Wdc5::parse(&bytes, &RICH).unwrap_err(),
            Wdc5Error::Unsupported {
                table: "Rich",
                what: "storage type"
            }
        );
    }

    #[test]
    fn w7_a_pallet_block_larger_than_its_columns_is_rejected() {
        let mut bytes = rich_bytes();
        let pallet_len = u32_in(&bytes, OFFSET_PALLET_SIZE);
        patch(
            &mut bytes,
            OFFSET_PALLET_SIZE,
            &u32::try_from(pallet_len + 4).unwrap().to_le_bytes(),
        );
        let error = Wdc5::parse(&bytes, &RICH).unwrap_err();
        assert!(matches!(
            error,
            Wdc5Error::Unsupported {
                what: "pallet block size",
                ..
            } | Wdc5Error::Unsupported {
                what: "header block layout",
                ..
            }
        ));
    }

    #[test]
    fn w7_a_table_whose_inline_id_column_is_not_declared_inline_is_unsupported() {
        static NO_ID: TableSchema = TableSchema {
            name: "NoId",
            file_data_id: 9,
            layout_hashes: &[HASH],
            fields: &[spec("Value", FieldType::U32, 1)],
            pallet_column_order_proven: false,
        };
        let bytes = Wdc5Builder::new(HASH)
            .column(ColKind::Plain { bits: 32 }, 1)
            .clear_section(vec![one_row(1, 1)])
            .build();
        assert_eq!(
            Wdc5::parse(&bytes, &NO_ID).unwrap_err(),
            Wdc5Error::Unsupported {
                table: "NoId",
                what: "inline id column"
            }
        );
    }

    #[test]
    fn a_table_without_sections_has_no_rows() {
        let bytes = one_builder().build();
        let table = Wdc5::parse(&bytes, &ONE).unwrap();
        assert_eq!(table.rows().count(), 0);
        assert_eq!(table.report().header_rows, 0);
    }

    fn read_everything(bytes: &[u8], schema: &'static TableSchema) -> Result<usize, Wdc5Error> {
        let table = Wdc5::parse(bytes, schema)?;
        let mut touched = 0;
        for row in table.rows() {
            for (field, column) in schema.fields.iter().enumerate() {
                for elem in 0..=usize::from(column.len) {
                    touched += usize::from(row.u32(field, elem).is_ok());
                    touched += usize::from(row.i32(field, elem).is_ok());
                    touched += usize::from(row.f32(field, elem).is_ok());
                    touched += usize::from(row.str(field, elem).is_ok());
                }
            }
        }
        Ok(touched)
    }

    #[test]
    fn w10_parse_and_every_accessor_never_panic_on_mutated_files() {
        let encrypted_and_copies = one_builder()
            .clear_section_with(vec![one_row(1, 1), one_row(2, 2)], vec![(3, 1)], 8)
            .encrypted_section(0xAB, vec![9, 10])
            .build();
        let fixtures: [(&str, Vec<u8>, &'static TableSchema); 4] = [
            ("rich", rich_bytes(), &RICH),
            ("array_first", array_first_bytes(), &ARRAY_FIRST_PROVEN),
            (
                "text",
                text_builder()
                    .clear_section(vec![text_row(1, s("alpha"), s("beta"))])
                    .clear_section(vec![text_row(2, s("gamma"), n(7))])
                    .build(),
                &TEXT,
            ),
            ("encrypted_and_copies", encrypted_and_copies, &ONE),
        ];
        for (name, valid, schema) in fixtures {
            assert!(read_everything(&valid, schema).is_ok(), "{name} is valid");
            assert_never_panics(name, 20_240_601, 10_000, &valid, |bytes| {
                read_everything(bytes, schema)
            });
        }
    }
}
