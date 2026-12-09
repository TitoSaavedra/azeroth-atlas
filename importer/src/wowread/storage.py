"""`CascStorage`: read-only facade over one product's local CASC storage.

Resolution chain: FileDataID -> (root) -> content key -> (encoding) -> encoding key -> (local index + archive)
-> BLTE -> bytes. The root and encoding files are decoded once, on first use. Resolved FileDataIDs and content
keys are memoized, so repeated lookups never scan the root again.

A FileDataID can have several root records (locale or resolution variants). `read_fdid` prefers the record with the
best locale when it is already installed and otherwise falls back to any locally indexed variant, so a partial
streaming install never hides a file that is present under another variant.
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from types import TracebackType

from .archive import ArchiveReader
from .blte import decode_blte
from .buildinfo import parse_build_info, select_product
from .config import BuildConfig, config_file_path, parse_build_config
from .encoding import EncodingFile
from .errors import FormatError, MissingFileError
from .index import LocalIndex
from .root import RootFile


class CascStorage:
    def __init__(self, wow_root: Path, product: str) -> None:
        """Open the local CASC store of one product.

        Args:
            wow_root: Folder that contains `Data/` and `.build.info`.
            product: TACT product name, for example `wowf`.

        Raises:
            FormatError: If `.build.info`, the build config or the local indices are malformed.
        """
        self._data_dir = wow_root / "Data"
        row = select_product(parse_build_info((wow_root / ".build.info").read_text(encoding="utf-8")), product)
        self._version = row.version
        self._config: BuildConfig = parse_build_config(
            config_file_path(self._data_dir, row.build_key).read_text(encoding="utf-8")
        )
        self._index = LocalIndex.load(self._data_dir / "data")
        self._archives = ArchiveReader(self._data_dir / "data")
        self._encoding: EncodingFile | None = None
        self._root: RootFile | None = None
        self._ckey_by_fdid: dict[int, bytes] = {}
        self._ekey_by_ckey: dict[bytes, bytes] = {}
        self._local_ekey_by_fdid: dict[int, bytes] = {}
        self._missing_local_fdids: set[int] = set()

    @property
    def build(self) -> str:
        """Client version from `.build.info`, for example `1.60.1.71139`."""
        return self._version

    def close(self) -> None:
        self._archives.close()

    def __enter__(self) -> CascStorage:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self.close()

    def read_ekey(self, ekey: bytes) -> bytes:
        """Return the decoded content of an encoding key (raises EncryptedBlockError for mode E blocks)."""
        location = self._index.find(ekey)
        if location is None:
            raise MissingFileError(f"encoding key {ekey.hex()} is not in the local indices")
        return decode_blte(self._archives.read(location))

    def locate_fdids(self, file_data_ids: Iterable[int]) -> dict[int, bytes]:
        """Map FileDataIDs to encoding keys. IDs that cannot be resolved are left out."""
        wanted = set(file_data_ids)
        missing_ckeys = wanted - self._ckey_by_fdid.keys()
        if missing_ckeys:
            self._ckey_by_fdid.update(self._root_file().resolve(missing_ckeys))

        ckeys = {fdid: self._ckey_by_fdid[fdid] for fdid in wanted if fdid in self._ckey_by_fdid}
        missing_ekeys = {ckey for ckey in ckeys.values() if ckey not in self._ekey_by_ckey}
        if missing_ekeys:
            self._ekey_by_ckey.update(self._encoding_file().lookup_many(missing_ekeys))
        return {fdid: self._ekey_by_ckey[ckey] for fdid, ckey in ckeys.items() if ckey in self._ekey_by_ckey}

    def locate_local_fdids(self, file_data_ids: Iterable[int]) -> dict[int, bytes]:
        """Map FileDataIDs to locally indexed encoding keys across all root variants.

        Unlike `locate_fdids`, which picks only the single best-locale root entry per FileDataID, this method inspects
        every candidate entry in the root file (in locale-preference order) and selects the first variant whose content
        key resolves in `encoding` and whose encoding key is present in the local `.idx` indices.

        Args:
            file_data_ids: FileDataIDs to resolve against the local CASC indices.

        Returns:
            Mapping from each locally available FileDataID to its encoding key. Missing or remote-only IDs are omitted.
        """
        wanted = set(file_data_ids)
        if not wanted:
            return {}
        pending = wanted - self._local_ekey_by_fdid.keys() - self._missing_local_fdids
        if pending:
            candidates_by_fdid = self._root_file().resolve_candidates(pending)
            unknown_ckeys = {
                ckey
                for ckeys in candidates_by_fdid.values()
                for ckey in ckeys
                if ckey not in self._ekey_by_ckey
            }
            if unknown_ckeys:
                self._ekey_by_ckey.update(self._encoding_file().lookup_many(unknown_ckeys))

            for fdid in pending:
                matched = False
                for ckey in candidates_by_fdid.get(fdid, ()):
                    ekey = self._ekey_by_ckey.get(ckey)
                    if ekey is not None and self._index.find(ekey) is not None:
                        self._local_ekey_by_fdid[fdid] = ekey
                        matched = True
                        break
                if not matched:
                    self._missing_local_fdids.add(fdid)

        return {fdid: self._local_ekey_by_fdid[fdid] for fdid in wanted if fdid in self._local_ekey_by_fdid}

    def read_fdid(self, file_data_id: int) -> bytes:
        """Return the decoded content of a FileDataID.

        The preferred locale variant is used when it is installed; otherwise the first variant present in the local
        indices wins. A partial streaming install therefore never hides a file that exists under another variant.

        Args:
            file_data_id: FileDataID to read.

        Returns:
            The decoded file bytes.

        Raises:
            MissingFileError: If no variant is resolvable or none is installed locally.
        """
        preferred = self.locate_fdids([file_data_id]).get(file_data_id)
        if preferred is not None and self._index.find(preferred) is not None:
            return self.read_ekey(preferred)
        local = self.locate_local_fdids([file_data_id]).get(file_data_id)
        if local is not None:
            return self.read_ekey(local)
        if preferred is not None:
            raise MissingFileError(f"FileDataID {file_data_id} is not in the local archives")
        raise MissingFileError(f"FileDataID {file_data_id} is not in the root or the encoding file")

    def _encoding_file(self) -> EncodingFile:
        if self._encoding is None:
            # `encoding = <content key> <encoding key>`: the file itself is stored under its encoding key.
            tokens = self._config.get_hex("encoding")
            if len(tokens) < 2:
                raise FormatError("build config 'encoding' has no encoding key")
            self._encoding = EncodingFile(self.read_ekey(tokens[1]))
        return self._encoding

    def _root_file(self) -> RootFile:
        if self._root is None:
            root_ckey = self._config.first_hex("root")
            root_ekey = self._encoding_file().lookup(root_ckey)
            if root_ekey is None:
                raise MissingFileError("the root content key is not in the encoding file")
            self._root = RootFile(self.read_ekey(root_ekey))
        return self._root
