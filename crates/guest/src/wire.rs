//! The core-wasm binding's wire shapes for the two host imports.
//!
//! Target-independent on purpose: the layouts are a contract with the host,
//! and a contract is checked natively, in the unit tests below, against
//! literals written from the specification rather than against the
//! constants the code itself uses.

/// The statuses a call answers (Isotope spec 11, *Status codes*): `0` for
/// success, `1` for a read of a path that holds nothing, and a negative
/// number for an error, carrying the protocol's error taxonomy.
pub const STATUS_OK: i32 = 0;
pub const STATUS_ABSENT: i32 = 1;

/// The negative statuses, in the spec's table. A status this does not name
/// is still an error; the binding says to treat an unknown negative number
/// as one, with its message as the only explanation.
pub const STATUS_NOT_FOUND: i32 = -1;
pub const STATUS_FORBIDDEN: i32 = -2;
pub const STATUS_CONFLICT: i32 = -3;
pub const STATUS_UNAVAILABLE: i32 = -4;
pub const STATUS_DEADLINE: i32 = -5;
pub const STATUS_CANCELLED: i32 = -6;
pub const STATUS_INVALID_PATH: i32 = -7;
pub const STATUS_RESOURCE_LIMIT: i32 = -8;
pub const STATUS_OTHER: i32 = -9;
pub const STATUS_INVALID_ARGUMENT: i32 = -10;

/// The ret record a call names: eight bytes, four-byte aligned, the
/// `(pointer, length)` of what the host placed in guest memory.
///
/// One shape for every answer. What the bytes *are* depends on the status:
/// the data on a successful read, the result path on a successful write, a
/// diagnostic on an error, and nothing at all — a zeroed record — on an
/// absent read. The layout is the wire format, so the representation is
/// pinned rather than left to the compiler.
#[repr(C, align(4))]
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Ret {
    pub pointer: u32,
    pub length: u32,
}

impl Ret {
    /// # Safety
    /// The record must name live bytes in this module's linear memory —
    /// which is what the host writes there.
    pub unsafe fn as_bytes<'a>(self) -> &'a [u8] {
        if self.length == 0 {
            return &[];
        }
        unsafe {
            core::slice::from_raw_parts(self.pointer as usize as *const u8, self.length as usize)
        }
    }
}

/// A path as the binding carries it: the segments joined with `/`.
///
/// Lossless because a segment of a valid path never contains `/`; the host
/// validates, and a malformed path is [`STATUS_INVALID_PATH`].
pub fn join(path: &[&[u8]], into: &mut Vec<u8>) {
    for (index, segment) in path.iter().enumerate() {
        if index > 0 {
            into.push(b'/');
        }
        into.extend_from_slice(segment);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The layouts are pinned against literals written from the specification,
    // not against the constants the code itself uses. Two sides that derive
    // their expectations from one definition cannot detect that the
    // definition is wrong; the host writes these offsets independently, so
    // this is where the two are made to agree with something outside both.

    /// `ret_ptr names 8 bytes of guest memory, 4-aligned, little-endian:
    /// offset 0: u32 ptr, offset 4: u32 len`.
    #[test]
    fn the_ret_record_is_a_pointer_then_a_length() {
        assert_eq!(core::mem::size_of::<Ret>(), 8);
        assert_eq!(core::mem::align_of::<Ret>(), 4);
        assert_eq!(core::mem::offset_of!(Ret, pointer), 0);
        assert_eq!(core::mem::offset_of!(Ret, length), 4);
    }

    #[test]
    fn the_statuses_are_the_specifications() {
        assert_eq!((STATUS_OK, STATUS_ABSENT), (0, 1));
        assert_eq!(
            [
                STATUS_NOT_FOUND,
                STATUS_FORBIDDEN,
                STATUS_CONFLICT,
                STATUS_UNAVAILABLE,
                STATUS_DEADLINE,
                STATUS_CANCELLED,
                STATUS_INVALID_PATH,
                STATUS_RESOURCE_LIMIT,
                STATUS_OTHER,
                STATUS_INVALID_ARGUMENT,
            ],
            [-1, -2, -3, -4, -5, -6, -7, -8, -9, -10]
        );
    }

    #[test]
    fn a_path_crosses_as_its_segments_joined() {
        let mut joined = Vec::new();
        join(&[b"iso", b"console", b"tx"], &mut joined);
        assert_eq!(joined, b"iso/console/tx");
        joined.clear();
        join(&[b"iso"], &mut joined);
        assert_eq!(joined, b"iso");
    }
}
