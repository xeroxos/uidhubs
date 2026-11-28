from flask import Flask, request, jsonify
import re
import requests
from datetime import datetime
from urllib.parse import urlparse, unquote, urljoin
from bs4 import BeautifulSoup

app = Flask(__name__)

class FacebookInfoExtractor:
    def __init__(self):
        self.headers = {
            'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
            'accept-language': 'en-US,en;q=0.9',
            'dpr': '1.5',
            'priority': 'u=0, i',
            'sec-ch-prefers-color-scheme': 'dark',
            'sec-ch-ua': '"Chromium";v="146", "Not-A.Brand";v="24", "Microsoft Edge";v="146"',
            'sec-ch-ua-full-version-list': '"Chromium";v="146.0.7680.76", "Not-A.Brand";v="24.0.0.0", "Microsoft Edge";v="146.0.3856.59"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-model': '""',
            'sec-ch-ua-platform': '"Windows"',
            'sec-ch-ua-platform-version': '"19.0.0"',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'none',
            'sec-fetch-user': '?1',
            'upgrade-insecure-requests': '1',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0'
        }

    @staticmethod
    def is_facebook_url(url):
        if not isinstance(url, str):
            return False
        try:
            parsed = urlparse(url)
            host = parsed.hostname or ''
            return (
                parsed.scheme == 'https'
                and (host == 'facebook.com' or host.endswith('.facebook.com'))
                and parsed.username is None
                and parsed.password is None
                and parsed.port in (None, 443)
            )
        except ValueError:
            return False

    def fetch_url(self, url):
        with requests.Session() as session:
            for _ in range(6):
                if not self.is_facebook_url(url):
                    return url, None
                try:
                    with session.get(
                        url, headers=self.headers, timeout=10, allow_redirects=False
                    ) as response:
                        if response.is_redirect:
                            url = urljoin(response.url, response.headers['Location'])
                            continue
                        return response.url, response.text if response.status_code == 200 else None
                except requests.RequestException:
                    return url, None
        return url, None

    def extract_profile_info(self, url):
        try:
            original_url = url
            url, html_content = self.fetch_url(url)
            if not html_content:
                return {
                    "status": "error",
                    "message": "Could not fetch profile page"
                }
            
            soup = BeautifulSoup(html_content, 'html.parser')
            
            # ========================
            # NAME EXTRACTION
            # ========================
            name = "Not found"
            name_tag = soup.find('meta', property='og:title')
            if name_tag and name_tag.get('content'):
                name = name_tag['content']
            
            # ========================
            # USERNAME EXTRACTION
            # ========================
            username = "Not found"
            userid = "Not found"
            id_match = re.search(r'profile\.php\?id=(\d+)', url)
            if not id_match:
                id_match = re.search(r'profile\.php\?id=(\d+)', original_url)
            if id_match:
                userid = id_match.group(1)
                username = userid
            else:
                url_tag = soup.find('meta', property='og:url')
                if url_tag and url_tag.get('content'):
                	url_match = re.search(r'facebook\.com/([^/?]+)', url_tag['content'])
                	if url_match:
                	    username = url_match.group(1)
            # ========================
            # USER ID EXTRACTION
            # ========================
            userid = "Not found"
            android_tag = soup.find('meta', property='al:android:url')
            if android_tag and android_tag.get('content'):
                id_match = re.search(r'profile/(\d+)', android_tag['content'])
                if id_match:
                    userid = id_match.group(1)
            
            # ========================
            # PROFILE PICTURE EXTRACTION
            # ========================
            profile_pic = "Not found"
            pic_tag = soup.find('meta', property='og:image')
            if pic_tag and pic_tag.get('content'):
                profile_pic = pic_tag['content']
            
            # ========================
            # COVER PHOTO EXTRACTION
            # ========================
            cover_photo = "Not found"
            cover_match = re.search(r'"cover_photo"[^}]*"uri":"([^"]+)"', html_content)
            if cover_match:
                cover_photo = cover_match.group(1).replace('\\', '')
            
            # ========================
            # GENDER EXTRACTION
            # ========================
            gender = "Not found"
            gender_match = re.search(r'"gender":"([^"]+)"', html_content, re.IGNORECASE)
            if gender_match:
                gender_text = gender_match.group(1)
                gender = "Male" if gender_text.lower() == "male" else "Female" if gender_text.lower() == "female" else gender_text
            
            # ========================
            # FOLLOWER/LIKES COUNT EXTRACTION
            # ========================
            follower_count = "Not found"
            
            # Method 1: og:description meta tag theke
            meta_desc = soup.find('meta', property='og:description')
            if meta_desc and meta_desc.get('content'):
                desc_content = meta_desc['content']
                # Pattern: "2,703 likes" or "2,703 followers"
                match = re.search(r'([\d,]+)\s+(?:likes|followers)', desc_content, re.IGNORECASE)
                if match:
                    follower_count = match.group(1).replace(',', '')
            
            # Method 2: Direct HTML e search (if meta tag fails)
            if follower_count == "Not found":
                match_likes = re.search(r'([\d,]+)\s+likes', html_content, re.IGNORECASE)
                match_followers = re.search(r'([\d,]+)\s+followers', html_content, re.IGNORECASE)
                
                if match_likes:
                    follower_count = match_likes.group(1).replace(',', '')
                elif match_followers:
                    follower_count = match_followers.group(1).replace(',', '')
            
            # Method 3: Specific div/span search (fallback)
            if follower_count == "Not found":
                # Generic pattern: find any span/div that contains number + likes/followers
                count_elem = soup.find(['span', 'div'], string=re.compile(r'[\d,]+ (?:likes|followers)', re.IGNORECASE))
                if count_elem:
                    count_match = re.search(r'([\d,]+)', count_elem.text)
                    if count_match:
                        follower_count = count_match.group(1).replace(',', '')
            
            if name == "Not found" and profile_pic == "Not found":
                return {
                    "status": "error",
                    "message": "Profile name and picture were not found",
                }

            return {
                "name": name,
                "username": username,
                "user_id": userid,
                "gender": gender,
                "profile_pic": profile_pic,
                "cover_photo": cover_photo,
                "follower_count": follower_count,  # New field added
                "status": "success"
            }
            
        except Exception as e:
            return {
                "status": "error",
                "message": f"Extraction failed: {str(e)}"
            }
    

extractor = FacebookInfoExtractor()

@app.route('/api/fb/', methods=['GET'])
def home():
    return jsonify({
        "name": "Facebook Information Extractor",
        "version": "2.0",
        "description": "Extract Facebook profile information",
        "endpoints": {
            "GET /": "API information",
            "GET /profile": "Extract profile info using ?url= parameter",
            "POST /profile": "Extract profile info with JSON body containing 'url' field",
        },
        "examples": {
            "profile_get": "/profile?url=https://www.facebook.com/zuck",
            "profile_post": "POST /profile with {\"url\": \"https://www.facebook.com/zuck\"}",
        }
    })

@app.route('/profile', methods=['GET', 'POST'])
def get_profile():
    if request.method == 'POST':
        data = request.get_json()
        url = data.get('url') if data else None
    else:
        url = request.args.get('url')
    
    if not url:
        return jsonify({
            "status": "error",
            "message": "Please provide a Facebook profile URL"
        }), 400
    
    if not extractor.is_facebook_url(url):
        return jsonify({
            "status": "error",
            "message": "Please provide a valid Facebook URL"
        }), 400
    
    result = extractor.extract_profile_info(url)
    
    if result.get('status') == 'error':
        return jsonify(result), 400
    
    return jsonify({
        "success": True,
        "data": result,
        "timestamp": datetime.now().isoformat()
    })

@app.route('/batch/profile', methods=['POST'])
def batch_profile():
    data = request.get_json()
    
    if not data or 'urls' not in data:
        return jsonify({
            "success": False,
            "error": "Please provide a list of URLs"
        }), 400
    
    urls = data['urls']
    
    if not isinstance(urls, list):
        return jsonify({
            "success": False,
            "error": "URLs must be a list"
        }), 400
    
    results = []
    for url in urls:
        if extractor.is_facebook_url(url):
            result = extractor.extract_profile_info(url)
        else:
            result = {
                "status": "error",
                "message": "Invalid Facebook URL"
            }
        results.append({
            "url": url,
            "result": result
        })
    
    return jsonify({
        "success": True,
        "results": results,
        "total": len(results),
        "timestamp": datetime.now().isoformat()
    })

@app.errorhandler(404)
def not_found(error):
    return jsonify({
        "success": False,
        "error": "Endpoint not found"
    }), 404

@app.errorhandler(500)
def internal_error(error):
    return jsonify({
        "success": False,
        "error": "Internal server error"
    }), 500

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5002, debug=True)