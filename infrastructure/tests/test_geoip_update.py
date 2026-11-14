import importlib.util
import io
import json
import os
import pathlib
import shutil
import subprocess
import tarfile
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('download_geoip', ROOT / 'scripts/download-geoip.py')
geoip = importlib.util.module_from_spec(spec)
spec.loader.exec_module(geoip)


def archive(path, name='release/GeoLite2-City.mmdb', content=b'candidate', symlink=False):
    with tarfile.open(path, 'w:gz') as output:
        info = tarfile.TarInfo(name)
        if symlink:
            info.type, info.linkname = tarfile.SYMTYPE, '/etc/passwd'
            output.addfile(info)
        else:
            info.size = len(content)
            output.addfile(info, io.BytesIO(content))


class GeoIPUpdateTests(unittest.TestCase):
    def test_credentials_are_structured_and_not_shell_executed(self):
        self.assertEqual(geoip.credentials({'Parameter': {'Value': json.dumps({'accountId': '123', 'licenseKey': 'fixture_key'})}}), ('123', 'fixture_key'))
        for value in ['not-json', '{}', '{"accountId":"$(command)","licenseKey":"fixture_key"}']:
            with self.assertRaises(ValueError):
                geoip.credentials({'Parameter': {'Value': value}})

    def test_archive_reads_only_database_bytes_and_rejects_wrong_files_or_links(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = pathlib.Path(folder)
            source, target = directory / 'archive.gz', directory / 'candidate.mmdb'
            archive(source, '../../GeoLite2-City.mmdb')
            geoip.extract_database(source, target)
            self.assertEqual(target.read_bytes(), b'candidate')
            for name, link in [('Country.mmdb', False), ('GeoLite2-City.mmdb', True)]:
                archive(source, name, symlink=link)
                with self.assertRaises(ValueError):
                    geoip.extract_database(source, target)

    def test_redirect_drops_authentication_on_storage_host_and_rejects_http(self):
        request = geoip.urllib.request.Request(geoip.URL, headers={'Authorization': 'Basic PRIVATE'})
        handler = geoip.SafeRedirect()
        redirected = handler.redirect_request(request, None, 302, '', {}, 'https://storage.example/download')
        self.assertIsNone(redirected.get_header('Authorization'))
        with self.assertRaises(ValueError):
            handler.redirect_request(request, None, 302, '', {}, 'http://storage.example/download')

    def test_failed_download_does_not_replace_existing_database_or_log_credentials(self):
        class FailedOpener:
            def open(self, *args, **kwargs):
                raise OSError('network failed')
        with tempfile.TemporaryDirectory() as folder:
            directory = pathlib.Path(folder)
            existing = directory / 'active.mmdb'
            existing.write_bytes(b'existing')
            with self.assertRaises(OSError):
                geoip.download({'Parameter': {'Value': '{"accountId":"123","licenseKey":"fixture_key"}'}}, directory, FailedOpener())
            self.assertEqual(existing.read_bytes(), b'existing')
            self.assertFalse((directory / 'download.tar.gz').exists())

    @unittest.skipIf(os.name == 'nt' or not shutil.which('bash') or not shutil.which('flock'), 'Requires Linux Bash and flock')
    def test_publish_noop_validation_failure_and_reload_rollback(self):
        for mode in ['success', 'unchanged', 'invalid', 'restart-failure', 'first-install-failure']:
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as folder:
                directory = pathlib.Path(folder)
                data = directory / 'geoip'
                data.mkdir()
                target = data / 'GeoLite2-City.mmdb'
                if mode != 'first-install-failure':
                    target.write_text('new' if mode == 'unchanged' else 'old')
                common = directory / 'common.sh'
                common.write_text('''
load_release() { :; }
require_data_disk() { :; }
aws() { printf '{}'; }
python3() { cat >/dev/null; printf new > "$2/GeoLite2-City.mmdb"; }
dc() {
  echo "$1" >> "$TEST_DIR/calls"
  if [[ $1 == run && $MODE == invalid ]]; then return 1; fi
  if [[ $1 == up ]]; then
    if [[ ! -f $TEST_DIR/restarted ]]; then
      touch "$TEST_DIR/restarted"
      if [[ $MODE == restart-failure || $MODE == first-install-failure ]]; then return 1; fi
    fi
  fi
}
''')
                script = (ROOT / 'scripts/update-geoip.sh').read_text().replace('/opt/pburls/current/infrastructure/scripts/common.sh', str(common)).replace('/srv/pburls-data/geoip', str(data)).replace('/run/lock/pburls-deploy.lock', str(directory / 'deploy.lock'))
                path = directory / 'update.sh'
                path.write_text(script)
                result = subprocess.run(['bash', str(path)], env={**os.environ, 'MODE': mode, 'TEST_DIR': str(directory), 'RELEASE_DIR': str(ROOT.parent)}, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0 if mode in ['success', 'unchanged'] else 1, result.stderr)
                if mode == 'first-install-failure':
                    self.assertFalse(target.exists())
                else:
                    self.assertEqual(target.read_text(), 'new' if mode in ['success', 'unchanged'] else 'old')
                calls = (directory / 'calls').read_text().splitlines()
                self.assertEqual(calls.count('up'), {'success': 1, 'unchanged': 0, 'invalid': 0, 'restart-failure': 2, 'first-install-failure': 2}[mode])
                self.assertFalse(list(data.glob('.update.*')))


if __name__ == '__main__':
    unittest.main()
