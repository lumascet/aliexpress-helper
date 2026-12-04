// Dev helper: serves the userscript to a browser tab for testing without a userscript manager.
// Usage: node dev/serve.js  ->  http://127.0.0.1:8765/aliexpress-helper.user.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'aliexpress-helper.user.js');
const PORT = 8765;

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.url.split('?')[0] === '/inject.html') {
    // loaded as an iframe inside an AliExpress tab: hands the script source to the parent page
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><script>
      fetch('/aliexpress-helper.user.js?' + Date.now()).then(r => r.text())
        .then(src => parent.postMessage({ aehSource: src }, '*'));
    </script>`);
  }
  if (req.url.split('?')[0] !== '/aliexpress-helper.user.js') { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
  res.end(fs.readFileSync(FILE));
}).listen(PORT, '127.0.0.1', () => console.log(`serving ${FILE} on http://127.0.0.1:${PORT}/aliexpress-helper.user.js`));
