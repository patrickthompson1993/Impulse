"""Verify all compiler artifacts before running any of them."""
import hashlib
from pathlib import Path

def verify(root):
    compiler = root / 'compiler'
    expected = {'compiler.wasm', 'darwin-arm64/cradle', 'windows-x64/cradle.exe', 'windows-arm64/cradle.exe'}
    records = {}
    for line in (compiler / 'SHA256SUMS').read_text().splitlines():
        checksum, name = line.split('  ')
        if name not in expected or name in records:
            raise ValueError('Unexpected entry in compiler/SHA256SUMS')
        records[name] = checksum
    if set(records) != expected:
        raise ValueError('Incomplete compiler checksums.')
    for name, checksum in records.items():
        path = compiler / name
        if path.is_symlink() or path.resolve() != path or hashlib.sha256(path.read_bytes()).hexdigest() != checksum:
            raise ValueError(f'Compiler verification failed for {name}. Restore it from a trusted copy.')
    print('Verified the WebAssembly, macOS and Windows compiler binaries.')

if __name__ == '__main__':
    verify(Path(__file__).resolve().parents[1])
