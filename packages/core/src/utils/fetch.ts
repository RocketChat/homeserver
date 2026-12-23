import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import https from 'node:https';

type RequestOptions = Parameters<typeof https.request>[1];

export type MultipartResult = {
	content: Buffer;
	headers?: Record<string, string>;
	redirect?: string;
};

/**
 * parses Matrix federation multipart/mixed media responses according to spec.
 * https://spec.matrix.org/v1.15/server-server-api/#get_matrixfederationv1mediadownloadmediaid
 */
function parseMultipart(buffer: Buffer, boundary: string): MultipartResult {
	// Encrypted bytes can contain blank lines and header-like strings. Only inspect the media part's headers.
	const separator = Buffer.from(`\r\n--${boundary}`);
	const first = buffer.indexOf(`--${boundary}\r\n`);
	if (first < 0) throw new Error('Missing Matrix metadata part');
	const part = buffer.indexOf(separator, first + separator.length);
	const closing = buffer.lastIndexOf(Buffer.from(`\r\n--${boundary}--`));
	if (part < 0 || part === closing) throw new Error('Missing Matrix media part');
	const start = part + separator.length;
	const end = buffer.indexOf('\r\n\r\n', start);
	if (end < 0 || end - start > 16384 || closing < end + 4) throw new Error('Invalid Matrix media part');
	const location = buffer.toString('latin1', start, end).match(/\r\nLocation:[ \t]*([^\r\n]+)/i);
	if (location) return { content: Buffer.alloc(0), redirect: location[1].trim() };
	return { content: buffer.subarray(end + 4, closing) };
}

async function handleJson<T>(contentType: string, body: () => Promise<Buffer>): Promise<T> {
	if (!contentType.includes('application/json')) {
		// drain the body so the socket is released before bailing out
		await body().catch(() => undefined);
		throw new Error('Content-Type is not application/json');
	}

	try {
		return JSON.parse((await body()).toString());
	} catch {
		throw new Error('Failed to parse JSON response');
	}
}

async function handleText(contentType: string, body: () => Promise<Buffer>): Promise<string> {
	if (!contentType.includes('text/')) {
		// drain the body so the socket is released before bailing out
		await body().catch(() => undefined);
		return '';
	}

	return (await body()).toString();
}

// the redirect URL should be fetched without Matrix auth
// and will only occur for media downloads as per Matrix spec
async function handleMultipartRedirect<T>(redirect: string): Promise<FetchResponse<T>> {
	const redirectResponse = await fetch<T>(new URL(redirect), {
		method: 'GET',
		headers: {},
	});

	if (!redirectResponse.ok) {
		throw new Error(`Failed to fetch media from redirect: ${redirect}`);
	}

	return redirectResponse;
}

async function handleMultipart<T>(
	contentType: string,
	body: () => Promise<Buffer>,
	maxBytes?: number,
	depth = 0,
): Promise<MultipartResult> {
	if (!/\bmultipart\b/i.test(contentType)) {
		throw new Error('Content-Type is not multipart');
	}

	// extract boundary from content-type header
	const boundaryMatch = contentType.match(/boundary=([^;,\s]+)/i);
	if (!boundaryMatch) {
		throw new Error('Boundary not found in Content-Type header');
	}

	// remove quotes if present
	const boundary = boundaryMatch[1].replace(/^["']|["']$/g, '');
	const multipart = parseMultipart(await body(), boundary);

	if (multipart.redirect) {
		if (maxBytes !== undefined) throw new Error('Media redirect not allowed');
		if (depth >= 5) {
			throw new Error('Too many redirects in multipart response');
		}

		const redirectResponse = await handleMultipartRedirect<T>(multipart.redirect);
		return handleMultipart(redirectResponse.headers['content-type'] || '', redirectResponse.body, undefined, depth + 1);
	}

	if (maxBytes !== undefined && multipart.content.length > maxBytes) throw new Error('Media exceeds size limit');
	return multipart;
}

export type FetchResponse<T> = {
	ok: boolean;
	status: number | undefined;
	errorCode?: string;
	headers: IncomingHttpHeaders;
	buffer: () => Promise<Buffer>;
	json: () => Promise<T>;
	text: () => Promise<string>;
	multipart: (maxBytes?: number) => Promise<MultipartResult>;
	body: () => Promise<Buffer>;
};

// lazily reads the full response body once, enforcing a size limit and cleaning up listeners.
// `isConsumed` lets fetch() drain an untouched body so the paused socket is always released.
function readBody(res: IncomingMessage, maxBytes = 50 * 1024 * 1024): { read: () => Promise<Buffer>; isConsumed: () => boolean } {
	let consumed = false;
	let body: Promise<Buffer>;

	const read = () => {
		consumed = true;
		if (!body) {
			body = new Promise<Buffer>((resolve, reject) => {
				const chunks: Buffer[] = [];

				let total = 0;

				const onData = (chunk: Buffer) => {
					total += chunk.length;
					if (total > maxBytes) {
						const err = new Error('Response exceeds size limit');
						res.destroy(err);
						cleanup();
						reject(err);
						return;
					}
					chunks.push(chunk);
				};
				const onEnd = () => {
					cleanup();
					resolve(Buffer.concat(chunks));
				};
				const onErr = (err: Error) => {
					cleanup();
					reject(err);
				};
				// 'aborted' is deprecated on IncomingMessage; 'close' fires on both normal
				// completion and premature termination, so reject only when the stream
				// closed without finishing (onEnd removes this listener on success).
				const onClose = () => {
					if (!res.readableEnded) {
						onErr(new Error('Response closed before it finished'));
					}
				};
				const cleanup = () => {
					res.off('data', onData);
					res.off('end', onEnd);
					res.off('error', onErr);
					res.off('close', onClose);
				};
				res.on('data', onData);
				res.once('end', onEnd);
				res.once('error', onErr);
				res.once('close', onClose);
				res.resume();
			});
		}

		return body;
	};

	return { read, isConsumed: () => consumed };
}

// fallback response returned when the request never produced a usable response
function errorResponse<T>(reason: string, errorCode?: string): FetchResponse<T> {
	return {
		ok: false,
		status: undefined,
		errorCode,
		headers: {},
		buffer: () => Promise.reject(reason),
		json: () => Promise.reject(reason),
		text: () => Promise.reject(reason),
		multipart: () => Promise.reject(reason),
		body: () => Promise.reject(reason),
	};
}

// works for both http and https. for https on a multihomed server (same server hosting
// multiple homeservers) we must verify the cert with the right SNI (hostname), or else the
// cert check fails because we connect through the ip and not the hostname (due to matrix spec).
export async function fetch<T>(url: URL, options: RequestInit & { maxResponseBytes?: number }): Promise<FetchResponse<T>> {
	const isHttps = url.protocol === 'https:';
	const transport = isHttps ? https : http;

	const requestParams: RequestOptions = {
		// for ipv6 remove square brackets as they come due to url standard
		host: url.hostname.replace(/^\[|\]$/g, ''), // IP
		port: url.port,
		method: options.method,
		path: url.pathname + url.search,
		headers: options.headers as IncomingHttpHeaders,
	};

	if (isHttps) {
		const host = (options.headers as IncomingHttpHeaders | undefined)?.Host;
		if (host) {
			requestParams.servername = new URL(`http://${host}`).hostname;
		}
	}

	try {
		const response: {
			statusCode: number | undefined;
			body: () => Promise<Buffer>;
			headers: IncomingHttpHeaders;
		} = await new Promise((resolve, reject) => {
			const request = transport.request(requestParams, (res) => {
				res.once('error', reject);
				res.pause();

				const bodyReader = readBody(res, options.maxResponseBytes);

				// Safety net: if the caller never reads the body, drain it on the next
				// tick so the paused socket is released instead of leaking. Callers are
				// expected to read the body (if at all) within the same turn as the
				// response, so a consumed body will have flagged itself before this runs.
				setImmediate(() => {
					if (!bodyReader.isConsumed()) {
						res.resume();
					}
				});

				resolve({
					statusCode: res.statusCode,
					headers: res.headers,
					body: bodyReader.read,
				});
			});

			const { signal } = options;
			if (signal) {
				const onAbort = () => request.destroy(new Error('Aborted'));
				signal.addEventListener('abort', onAbort, { once: true });
				request.once('close', () => signal.removeEventListener('abort', onAbort));
			}

			request.on('error', (err) => {
				reject(err);
			});

			// TODO: Make @hs/core fetch timeout configurable
			request.setTimeout(20_000, () => {
				request.destroy(new Error('Request timed out after 20s'));
			});

			request.end(options.body);
		});

		const contentType = response.headers['content-type'] || '';

		return {
			ok: response.statusCode ? response.statusCode >= 200 && response.statusCode < 300 : false,
			buffer: () => response.body(),
			json: () => handleJson<T>(contentType, response.body),
			text: () => handleText(contentType, response.body),
			multipart: (maxBytes) => handleMultipart(contentType, response.body, maxBytes),
			body: response.body,
			status: response.statusCode,
			headers: response.headers,
		};
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);

		const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
		return errorResponse<T>(reason, code);
	}
}
