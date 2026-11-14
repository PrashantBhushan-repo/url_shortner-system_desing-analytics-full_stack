#!/usr/bin/env python3
"""Download a candidate only; credentials arrive on stdin, never in argv/logs."""
import base64
import json
import pathlib
import re
import shutil
import sys
import tarfile
import urllib.parse
import urllib.request

URL = 'https://download.maxmind.com/geoip/databases/GeoLite2-City/download?suffix=tar.gz'
MAX_BYTES = 256 * 1024 * 1024


class SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl).scheme != 'https':
            raise ValueError('Insecure download redirect')
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        # Presigned storage URLs do not need MaxMind's account credentials.
        if redirected and urllib.parse.urlsplit(newurl).netloc != urllib.parse.urlsplit(req.full_url).netloc:
            redirected.remove_header('Authorization')
        return redirected


def credentials(payload):
    value = json.loads(payload['Parameter']['Value'])
    account, key = str(value.get('accountId', '')), value.get('licenseKey', '')
    if not re.fullmatch(r'[0-9]+', account) or not isinstance(key, str) or not re.fullmatch(r'[A-Za-z0-9_-]{8,256}', key):
        raise ValueError('Expected accountId and licenseKey in the SecureString JSON')
    return account, key


def extract_database(archive, destination):
    # Read only the exact regular-file basename; never extract archive paths.
    with tarfile.open(archive, mode='r:gz') as source:
        matches = [item for item in source.getmembers() if pathlib.PurePosixPath(item.name).name == 'GeoLite2-City.mmdb']
        if len(matches) != 1 or not matches[0].isfile() or not 0 < matches[0].size <= MAX_BYTES:
            raise ValueError('Invalid GeoLite2 City archive')
        with source.extractfile(matches[0]) as reader, open(destination, 'wb') as output:
            shutil.copyfileobj(reader, output, 1024 * 1024)
        if destination.stat().st_size != matches[0].size:
            raise ValueError('Incomplete GeoLite2 City database')
    destination.chmod(0o644)


def download(payload, directory, opener=None):
    account, key = credentials(payload)
    auth = base64.b64encode(f'{account}:{key}'.encode()).decode()
    request = urllib.request.Request(URL, headers={'Authorization': 'Basic ' + auth, 'User-Agent': 'PBUrls-GeoIP-Updater'})
    opener = opener or urllib.request.build_opener(SafeRedirect())
    archive = directory / 'download.tar.gz'
    try:
        with opener.open(request, timeout=60) as response, open(archive, 'wb') as output:
            size = 0
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError('GeoIP download exceeds size limit')
                output.write(chunk)
        extract_database(archive, directory / 'GeoLite2-City.mmdb')
    finally:
        archive.unlink(missing_ok=True)


if __name__ == '__main__':
    try:
        download(json.load(sys.stdin), pathlib.Path(sys.argv[1]))
        print('GeoIP candidate downloaded; validation is required before installation.')
    except Exception:
        # URLs, HTTP exception bodies and credentials must never enter journal logs.
        print('GeoIP download failed. Existing database unchanged. Check the MaxMind SecureString, subscription and HTTPS connectivity.', file=sys.stderr)
        sys.exit(1)
