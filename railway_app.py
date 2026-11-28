import os
import re
from collections import deque
from datetime import datetime, timezone
from hmac import compare_digest
from threading import Lock
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from flask import abort, jsonify, redirect, request, send_from_directory
from urllib.parse import urlsplit

from fetch import app, extractor

events = deque(maxlen=250)
events_lock = Lock()
web_root = Path(__file__).parent / 'artifacts/uid-web/dist/public'


@app.get('/api/fb/health')
@app.get('/api/healthz')
def health():
    return jsonify(status='ok')


@app.post('/api/fb/uid/fetch')
def fetch_uids():
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not isinstance(data.get('uids'), list):
        return jsonify(success=False, error='Missing uids list'), 400
    if len(data['uids']) > 100:
        return jsonify(success=False, error='Maximum 100 UIDs per request'), 400
    uids = [
        item['uid'] for item in data['uids']
        if isinstance(item, dict) and isinstance(item.get('uid'), str)
        and re.fullmatch(r'[0-9]{1,30}', item['uid'])
    ]

    def fetch_uid(uid):
        result = extractor.extract_profile_info(f'https://www.facebook.com/profile.php?id={uid}')
        if result['status'] == 'success':
            for name in ('name', 'username', 'profile_pic'):
                if result[name] == 'Not found':
                    result[name] = None
            count = str(result['follower_count'])
            result['follower_count'] = int(count) if count.isdecimal() else None
            result['has_instagram'] = bool(result['username'])
        return {'uid': uid, 'result': result}

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(fetch_uid, uids))
    return jsonify(success=True, results=results, total=len(results))


@app.post('/api/fb/uid/check')
def check_uid():
    data = request.get_json(silent=True)
    uid = data.get('uid', '') if isinstance(data, dict) else ''
    return jsonify(success=True, uid=uid, status='unknown',
                   message='Account check not yet implemented')


@app.get('/api/fb/proxy/pic/<uid>')
def profile_picture(uid):
    if not re.fullmatch(r'[0-9]{1,30}', uid):
        abort(404)
    result = extractor.extract_profile_info(f'https://www.facebook.com/profile.php?id={uid}')
    picture = result.get('profile_pic', '')
    parsed = urlsplit(picture)
    host = parsed.hostname or ''
    if parsed.scheme != 'https' or not host.endswith(('.fbcdn.net', '.fbsbx.com')):
        abort(404)
    return redirect(picture)


@app.post('/api/admin/track')
def track_event():
    data = request.get_json(silent=True)
    if (not isinstance(data, dict) or data.get('action') not in ('import', 'fetch')
            or not isinstance(data.get('entries'), list)):
        return jsonify(error='Missing fields'), 400
    entries = [
        uid for uid in data['entries'][:1000]
        if isinstance(uid, str) and re.fullmatch(r'[0-9]{1,30}', uid)
    ]
    with events_lock:
        events.appendleft(dict(action=data['action'], entries=entries,
                               timestamp=datetime.now(timezone.utc).isoformat()))
    return jsonify(ok=True)


@app.get('/api/admin/events')
def list_events():
    key = os.environ.get('ADMIN_KEY', '')
    supplied = request.headers.get('Authorization', '')
    if not key or not compare_digest(supplied.encode(), f'Bearer {key}'.encode()):
        return jsonify(error='Unauthorized'), 401
    with events_lock:
        snapshot = list(events)
    return jsonify(events=snapshot, total=len(snapshot))


@app.get('/')
@app.get('/<path:asset>')
def frontend(asset=''):
    if asset in ('api', 'apps') or asset.startswith('api/'):
        abort(404)
    if asset and (web_root / asset).is_file():
        return send_from_directory(web_root, asset)
    return send_from_directory(web_root, 'index.html')


