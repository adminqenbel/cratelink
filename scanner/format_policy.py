"""File content policy for File Link's scanner."""
import json
import re
import stat
import subprocess
import tempfile
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree

FORMATS = json.loads((Path(__file__).parent.parent / "lib/file-formats.json").read_text(encoding="utf-8"))
MAX_BYTES = 50_000_000
MAX_ARCHIVE_BYTES = 125_000_000
MAX_ZIP_FILES = 50
OFFICE_MAIN = {
    "docx": ("word/document.xml", "wordprocessingml.document"),
    "xlsx": ("xl/workbook.xml", "spreadsheetml.sheet"),
    "pptx": ("ppt/presentation.xml", "presentationml.presentation"),
}
OFFICE_PART_EXTENSIONS = {"xml", "rels"} | {
    suffix for suffix, types in FORMATS.items()
    if any(mime.startswith(("image/", "audio/", "video/")) for mime in types)
}
TEXT_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
ACTIVE_TEXT = re.compile(r"^(?:#!|<!doctype\s+html|<html\b|<script\b|<svg\b|<\?xml\b)", re.I)


class Unsupported(ValueError):
    """The object cannot be safely accepted as a supported format."""


def extension(name):
    stem, dot, suffix = name.strip().rpartition(".")
    suffix = suffix.lower()
    if not stem or not dot or suffix not in FORMATS:
        raise Unsupported()
    return suffix


def identify(path):
    return subprocess.run(
        ["file", "--brief", "--mime-type", "--", str(path)],
        check=True, text=True, capture_output=True, timeout=5,
    ).stdout.strip()


def load_archive(path, *, max_files):
    archive = zipfile.ZipFile(path)
    try:
        entries = archive.infolist()
        if not entries or len(entries) > max_files or sum(info.file_size for info in entries) > MAX_ARCHIVE_BYTES:
            raise Unsupported()
        seen = set()
        for info in entries:
            name = info.orig_filename.rstrip("/")
            parts = name.split("/")
            mode = info.external_attr >> 16
            if (
                not name or any(part in ("", ".", "..") for part in parts)
                or "\\" in name or ":" in name or TEXT_CONTROL.search(name)
                or name.casefold() in seen or stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR)
                or info.flag_bits & 0x41 or info.file_size > MAX_BYTES
                or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or info.is_dir() and info.file_size != 0
            ):
                raise Unsupported()
            seen.add(name.casefold())
        return archive
    except BaseException:
        archive.close()
        raise


def office_package(path, suffix):
    required_part, expected_type = OFFICE_MAIN[suffix]
    with load_archive(path, max_files=512) as archive:
        names = archive.namelist()
        if not {"[Content_Types].xml", "_rels/.rels", required_part}.issubset(names):
            raise Unsupported()
        if archive.getinfo("[Content_Types].xml").file_size > 256_000:
            raise Unsupported()
        if any(re.search(r"(^|/)(activex|embeddings)(/|$)|vbaproject", name, re.I) for name in names):
            raise Unsupported()
        if any(
            entry.filename.rpartition(".")[2].lower() not in OFFICE_PART_EXTENSIONS
            for entry in archive.infolist() if not entry.is_dir()
        ):
            raise Unsupported()
        content = archive.read("[Content_Types].xml")
        if b"<!DOCTYPE" in content.upper():
            raise Unsupported()
        root = ElementTree.fromstring(content)
        expected = "application/vnd.openxmlformats-officedocument." + expected_type + ".main+xml"
        parts = {entry.attrib.get("PartName"): entry.attrib.get("ContentType", "") for entry in root}
        if parts.get("/" + required_part) != expected:
            raise Unsupported()
        for entry in root:
            content_type = entry.attrib.get("ContentType", "").lower()
            if any(marker in content_type for marker in ("macroenabled", "vbaproject", "activex", "oleobject")):
                raise Unsupported()


def inspect(path, name, *, allow_bundle=True):
    suffix = extension(name)
    if suffix in OFFICE_MAIN:
        office_package(path, suffix)
        return
    if suffix == "zip":
        if not allow_bundle:
            raise Unsupported()
        with load_archive(path, max_files=MAX_ZIP_FILES) as archive:
            files = [entry for entry in archive.infolist() if not entry.is_dir()]
            if not files:
                raise Unsupported()
            for entry in files:
                if not entry.file_size:
                    raise Unsupported()
                with archive.open(entry) as source, tempfile.NamedTemporaryFile() as extracted:
                    remaining = entry.file_size
                    while remaining:
                        chunk = source.read(min(remaining, 131_072))
                        if not chunk:
                            raise Unsupported()
                        extracted.write(chunk)
                        remaining -= len(chunk)
                    if source.read(1):
                        raise Unsupported()
                    extracted.flush()
                    inspect(Path(extracted.name), entry.filename, allow_bundle=False)
        return
    if identify(path) not in FORMATS[suffix]:
        raise Unsupported()
    if suffix in ("txt", "csv"):
        text = path.read_text(encoding="utf-8-sig")
        if TEXT_CONTROL.search(text) or ACTIVE_TEXT.match(text.lstrip()):
            raise Unsupported()


def is_supported(path, name):
    try:
        inspect(path, name)
        return True
    except (Unsupported, UnicodeError, ElementTree.ParseError, zipfile.BadZipFile, EOFError, zlib.error, RuntimeError):
        return False
