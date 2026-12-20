// 딜레이캠 — 한 기기에서 찍는 영상을 다른 기기에서 몇 초 늦게 보여줍니다.
// 추가 설치 없이 Node.js만으로 동작합니다.
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, exec } = require('child_process');

const HTTP_PORT = parseInt(process.env.DELAYCAM_HTTP_PORT, 10) || 8080;
const HTTPS_PORT = parseInt(process.env.DELAYCAM_HTTPS_PORT, 10) || 8443;
const DEFAULT_DELAY = 2; // 초
const MAX_DELAY = 30; // 초
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const PUBLIC = path.join(__dirname, 'public');
const CERT_DIR = path.join(__dirname, '.cert');

const viewers = new Set(); // { res, delayMs }
let lastFrameAt = 0;
let frameCount = 0;

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  // 집·사무실 와이파이 주소(192.168.x.x 등)를 맨 앞에 둔다
  const isPrivate = (a) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
  return out.sort((a, b) => isPrivate(b) - isPrivate(a));
}

function sendFile(res, name, type) {
  fs.readFile(path.join(PUBLIC, name), (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

// 촬영 기기가 보낸 "찍은 시각"을 이 컴퓨터 시계로 옮겨서, 전송이 들쭉날쭉해도 찍힌 간격 그대로 내보낸다.
const cam = { id: null, offset: Infinity, lastAt: 0 };

function dueTime(camId, shotAt, now) {
  if (!Number.isFinite(shotAt)) return now;
  if (camId !== cam.id || now - cam.lastAt > 2000) {
    cam.id = camId;
    cam.offset = Infinity;
  }
  // 가장 빨리 도착한 장면을 기준으로 삼고, 두 기기 시계가 조금씩 어긋나는 것은 천천히 따라간다
  cam.offset = Math.min(cam.offset + 0.02, now - shotAt);
  cam.lastAt = now;
  return shotAt + cam.offset;
}

function broadcast(frame, due) {
  const now = Date.now();
  for (const v of viewers) {
    setTimeout(() => {
      if (!viewers.has(v)) return;
      if (due < v.lastDue) return; // 순서가 뒤바뀐 장면은 버린다
      // 보는 쪽 통신이 밀리면 프레임을 건너뛰어 지연이 더 늘어나지 않게 한다
      if (v.res.writableLength > 4 * 1024 * 1024) return;
      v.lastDue = due;
      v.res.write(
        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`
      );
      v.res.write(frame);
      v.res.write('\r\n');
    }, Math.max(0, due + v.delayMs - now));
  }
}

function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'GET' && p === '/') return sendFile(res, 'index.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && p === '/camera') return sendFile(res, 'camera.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && p === '/view') return sendFile(res, 'view.html', 'text/html; charset=utf-8');

  if (req.method === 'GET' && p === '/info') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(
      JSON.stringify({
        addresses: lanAddresses(),
        httpPort: HTTP_PORT,
        httpsPort: HTTPS_PORT,
        httpsReady,
        cameraLive: Date.now() - lastFrameAt < 2000,
        viewers: viewers.size,
        defaultDelay: DEFAULT_DELAY,
      })
    );
  }

  if (req.method === 'POST' && p === '/frame') {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_FRAME_BYTES) {
        res.writeHead(413);
        res.end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size === 0 || size > MAX_FRAME_BYTES) return;
      const now = Date.now();
      lastFrameAt = now;
      frameCount++;
      broadcast(Buffer.concat(chunks), dueTime(req.headers['x-cam'], parseFloat(req.headers['x-shot-at']), now));
      res.writeHead(204);
      res.end();
    });
    return;
  }

  // 보는 중에 끊지 않고 지연 시간만 바꾼다
  if (req.method === 'POST' && p === '/delay') {
    const d = parseFloat(url.searchParams.get('delay'));
    const id = url.searchParams.get('id');
    if (Number.isFinite(d) && id) {
      for (const v of viewers) {
        if (v.id === id) v.delayMs = Math.round(Math.min(MAX_DELAY, Math.max(0, d)) * 1000);
      }
    }
    res.writeHead(204);
    return res.end();
  }

  if (req.method === 'GET' && p === '/stream.mjpg') {
    let delay = parseFloat(url.searchParams.get('delay'));
    if (!Number.isFinite(delay)) delay = DEFAULT_DELAY;
    delay = Math.min(MAX_DELAY, Math.max(0, delay));
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'close',
    });
    res.flushHeaders();
    const v = { id: url.searchParams.get('id'), res, delayMs: Math.round(delay * 1000), lastDue: -Infinity };
    res.socket.setNoDelay(true);
    viewers.add(v);
    req.on('close', () => viewers.delete(v));
    return;
  }

  res.writeHead(404);
  res.end('not found');
}

// 휴대폰 브라우저는 https 주소에서만 카메라를 허용하므로, 이 컴퓨터 전용 인증서를 한 번 만들어 둔다.
function loadOrCreateCert() {
  const keyFile = path.join(CERT_DIR, 'key.pem');
  const certFile = path.join(CERT_DIR, 'cert.pem');
  if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    fs.mkdirSync(CERT_DIR, { recursive: true });
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
        '-days', '800', '-subj', '/CN=delaycam'],
      { stdio: 'ignore' }
    );
  }
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

let httpsReady = false;

http
  .createServer(handler)
  .on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log('\n이미 딜레이캠이 켜져 있는 것 같습니다. 열려 있는 다른 딜레이캠 창을 닫고 다시 실행해 주세요.\n');
    } else {
      console.log(e.message);
    }
    process.exit(1);
  })
  .listen(HTTP_PORT, () => {
    try {
      https
        .createServer(loadOrCreateCert(), handler)
        .on('error', (e) => console.log('https를 켜지 못했습니다: ' + e.message))
        .listen(HTTPS_PORT, () => {
          httpsReady = true;
        });
    } catch (e) {
      console.log('https를 켜지 못했습니다(휴대폰으로 촬영 불가, 이 컴퓨터로 촬영은 가능): ' + e.message);
    }

    const ip = lanAddresses()[0] || '(와이파이 주소를 찾지 못함)';
    console.log('\n===== 딜레이캠이 켜졌습니다 =====\n');
    console.log('이 컴퓨터에서:      http://localhost:' + HTTP_PORT);
    console.log('다른 기기에서 보기:  http://' + ip + ':' + HTTP_PORT + '/view');
    console.log('다른 기기로 촬영:    https://' + ip + ':' + HTTPS_PORT + '/camera');
    console.log('\n(같은 와이파이에 연결되어 있어야 합니다. 끄려면 이 창을 닫으세요.)\n');
    if (!process.env.DELAYCAM_NO_OPEN) exec('open http://localhost:' + HTTP_PORT);
  });
