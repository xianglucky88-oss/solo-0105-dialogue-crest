import {createServer} from 'node:http';
import {createReadStream, statSync} from 'node:fs';
import {resolve, sep, extname} from 'node:path';

const root = resolve('dist');
const types = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8'};
try { statSync(resolve(root, 'index.html')); } catch { throw new Error('请先执行 npm run build。'); }
const server = createServer((request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const file = resolve(root, pathname === '/' ? 'index.html' : `.${pathname}`);
    const type = types[extname(file)];
    if (!file.startsWith(root + sep) || !type || !statSync(file).isFile()) throw new Error('missing');
    response.writeHead(200, {'Content-Type': type, 'X-Content-Type-Options': 'nosniff'});
    const stream = createReadStream(file);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  } catch { response.writeHead(404).end('Not found'); }
});
const port = Number(process.env.PORT || 8080);
server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`));
