import { afterAll, beforeAll, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { fetch } from './fetch';

const bytes = Buffer.from('\u0000\r\nLocation: data\r\n\r\nbinary\r\n\r\n', 'binary');
const server = createServer(({ url }, res) => {
	if (url === '/reset') return res.destroy();
	res.writeHead(200, { 'Content-Type': 'multipart/mixed; boundary="sample"' });
	if (url === '/synapse') res.write('\r\n');
	res.write('--sample\r\nContent-Type: application/json\r\n\r\n{}\r\n--sample\r\nContent-Type: application/octet-stream\r\n');
	if (url === '/redirect') res.write('Location: https://unrelated.invalid/asset\r\n');
	res.write('\r\n');
	res.write(bytes);
	res.end('\r\n--sample--\r\n');
});
let origin: string;
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.close();
});

it('retains the connection error code without inventing an HTTP status', async () => {
	const response = await fetch(new URL('/reset', origin), {});
	expect(response).toMatchObject({ ok: false, status: undefined, errorCode: 'ECONNRESET' });
});
it('preserves arbitrary encrypted bytes, including header-like data, without interpreting them as a redirect', async () => {
	const response = await fetch(new URL(origin), {});
	expect((await response.multipart(bytes.length)).content).toEqual(bytes);
});
it('ignores the leading CRLF before Synapse metadata and returns only the encrypted file', async () => {
	const response = await fetch(new URL('/synapse', origin), {});
	expect((await response.multipart(1024)).content).toEqual(bytes);
});
it('limits both the decoded media part and a chunked HTTP body', async () => {
	const file = await fetch(new URL(origin), {});
	await expect(file.multipart(bytes.length - 1)).rejects.toThrow('size limit');
	const chunks = await fetch(new URL(origin), { maxResponseBytes: 64 });
	await expect(chunks.buffer()).rejects.toThrow('size limit');
});
it('rejects CDN redirects for room-scoped encrypted downloads', async () => {
	const response = await fetch(new URL('/redirect', origin), {});
	await expect(response.multipart(1024)).rejects.toThrow('redirect not allowed');
});
