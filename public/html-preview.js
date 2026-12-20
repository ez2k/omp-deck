// The opaque iframe cannot use the dashboard's authenticated API. Resolve static
// dependencies here, before any project script runs; never give it a fetch bridge.
const policy = [
	"default-src 'none'", "base-uri 'none'", "form-action 'none'",
	"style-src 'unsafe-inline' data:", "script-src 'unsafe-inline' data:",
	"img-src data:", "font-src data:", "media-src data:", "worker-src 'none'",
].join('; ');
const types = {
	css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
	png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
	webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
	woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf',
};

function dataUrl(blob) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

// Runs first in the sandbox. Fragment links in srcdoc would otherwise resolve on
// the embedding dashboard. For other pages send only a preassigned link index.
function pageLinks() {
	document.addEventListener('click', event => {
		const link = event.target.closest?.('a[href]');
		if (!link || event.defaultPrevented) return;
		event.preventDefault();
		const href = link.getAttribute('href');
		if (href.startsWith('#')) {
			if (href === '#') window.scrollTo(0, 0);
			else document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
		} else if (event.isTrusted && link.dataset.page) {
			parent.postMessage({ previewPage: Number(link.dataset.page) }, '*');
		}
	});
}

export async function preparePage(html, doc, resolve, url, signal) {
	// A detached document has no browsing context: parsing cannot fetch resources.
	const page = document.implementation.createHTMLDocument('');
	page.documentElement.innerHTML = html;
	for (const node of page.querySelectorAll('base, meta[http-equiv], iframe, object, embed, link:not([rel~="stylesheet"])')) node.remove();
	const links = [];
	for (const a of page.querySelectorAll('a[href]')) {
		a.removeAttribute('data-page');
		const href = a.getAttribute('href');
		const target = resolve(doc, href);
		if (target && /\.html?$/i.test(target.path)) a.dataset.page = links.push(target);
	}

	// Bound inlined assets, especially on mobile and remote sessions. A missing
	// image or stylesheet must not prevent the rest of the page from rendering.
	const assets = new Map();
	let remaining = 24 * 1024 * 1024;
	async function asset(from, href, kind) {
		if (!href || /^(?:data:|#)/i.test(href)) return href;
		const target = resolve(from, href);
		if (!target) return '';
		const ext = /\.([a-z0-9]+)$/i.exec(target.path)?.[1].toLowerCase();
		const type = types[ext];
		if (typeof type !== 'string' || !type.startsWith(kind)) return '';
		if (!assets.has(target.path)) {
			if (assets.size >= 128 || remaining <= 0) return '';
			assets.set(target.path, (async () => {
				signal.throwIfAborted();
				const res = await fetch(url(target), { signal });
				if (!res.ok || !res.body) return '';
				// Proxies may omit Content-Length or report the compressed length.
				if (Number(res.headers.get('content-length')) > remaining) {
					await res.body.cancel();
					return '';
				}
				const reader = res.body.getReader();
				const chunks = [];
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					if (value.byteLength > remaining) {
						await reader.cancel();
						return '';
					}
					remaining -= value.byteLength;
					chunks.push(value);
				}
				const blob = new Blob(chunks, { type });
				if (type !== 'text/css') return dataUrl(blob);
				const css = await rewriteCss(target, await blob.text());
				return dataUrl(new Blob([css], { type: 'text/css;charset=utf-8' }));
			})().catch(error => {
				if (signal.aborted) throw error;
				return '';
			}));
		}
		return assets.get(target.path);
	}
	async function rewriteCss(from, css) {
		const pattern = /url\(\s*(['"]?)([^'"()]+?)\1\s*\)/gi;
		const replacements = await Promise.all(Array.from(css.matchAll(pattern), async ([original, , href]) => {
			if (/^(?:data:|#)/i.test(href)) return original;
			const src = await asset(from, href, /\.(?:woff2?|ttf|otf)(?:[?#]|$)/i.test(href) ? 'font/' : 'image/');
			return src ? `url("${src}")` : 'none';
		}));
		let index = 0;
		return css.replace(pattern, () => replacements[index++]);
	}
	for (const node of page.querySelectorAll('[srcset]')) node.removeAttribute('srcset');
	await Promise.all(Array.from(page.querySelectorAll('img[src], script[src], link[href], style, [style], video[poster], image[href]'), async node => {
		if (node.hasAttribute('style')) node.setAttribute('style', await rewriteCss(doc, node.getAttribute('style')));
		if (node.localName === 'style') node.textContent = await rewriteCss(doc, node.textContent);
		const attr = { img: 'src', script: 'src', link: 'href', video: 'poster', image: 'href' }[node.localName];
		if (!attr || !node.hasAttribute(attr)) return;
		const kind = node.localName === 'script' ? 'text/javascript' : node.localName === 'link' ? 'text/css' : 'image/';
		const src = await asset(doc, node.getAttribute(attr), kind);
		if (src) node.setAttribute(attr, src);
		else node.removeAttribute(attr);
	}));
	const prefix = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><script>(${pageLinks.toString()})()</script>`;
	return { srcdoc: prefix + page.documentElement.outerHTML, links };
}
