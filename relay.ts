/**
 * Self-hosted collab relay, ported from omp's `packages/collab-web/scripts/local-relay.ts` (v18.15.0),
 * plus static serving of the collab-web guest client built from the same tag (`collab-web/`).
 *
 * Contract (identical to wss://my.omp.sh):
 * - `GET /r/<roomId>?role=host|guest` upgrades to a WebSocket.
 * - The host creates the room; a second host is closed with 4009, a guest for a missing room with 4004.
 * - Host binary frames: envelope peerId 0 broadcasts to every guest, peerId N targets that guest.
 * - Guest binary frames: the 4-byte envelope header is rewritten to the sender's peerId, then sent to the host.
 * - TEXT control to the host: `{"t":"peer-joined","peer":N}` / `{"t":"peer-left","peer":N}`.
 * - Host disconnect: TEXT `{"t":"room-closed"}` to every guest, then close 4001.
 * Payloads are end-to-end encrypted; the relay never sees plaintext.
 */
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const ROOM_PATH_RE = /^\/r\/([A-Za-z0-9_-]{10,64})$/;
const ENVELOPE_HEADER_LENGTH = 4;
const HASHED_ASSET_RE = /^\/[a-z0-9]{8}\.[a-z0-9]+$/;

interface SocketData {
	roomId: string;
	role: "host" | "guest";
	/** Assigned on open for guests; the host stays 0. */
	peerId: number;
	/** Guests: bytes still to send, and when that last went down (a guest that stops reading is dropped). */
	lastBuffered?: number;
	progressAt?: number;
}

type RelaySocket = ServerWebSocket<SocketData>;

interface Room {
	host: RelaySocket;
	guests: Map<number, RelaySocket>;
	nextPeerId: number;
	/** The host's frames are not being read (a guest is behind); since when, and when it was last ponged. */
	pausedAt: number | null;
	pongAt: number;
}

const rooms = new Map<string, Room>();

// ---------- backpressure: a guest that falls behind slows its host down instead of piling up here ----------
//
// The host sends every streaming update in full (each carries the whole message so far) and only
// drops superseded ones when its own socket backs up. Over loopback that never happens, so for a
// guest on a slow link the relay used to buffer hundreds of MB, the guest fell minutes behind (a
// join timed out waiting for its welcome behind that backlog) and was finally cut off. Hosts on this
// computer connect through HOST_PORT instead, where the relay can stop reading from them: their own
// queue then backs up, keeps only the newest update and sheds a peer that cannot keep up.

/** Loopback port the dashboard's sessions use as their relay (collab-overlay*.yml). */
export const HOST_PORT = 7472;
/** A guest with more than this waiting pauses its host; reading resumes once every guest is below LOW. */
const GUEST_HIGH_BYTES = 2 * 1024 * 1024;
const GUEST_LOW_BYTES = 512 * 1024;
/** A guest whose backlog has not gone down for this long has stopped reading: it is dropped and rejoins. */
const GUEST_STALL_MS = 45_000;
/** omp hosts reconnect after hearing nothing for 40 s; a paused host is ponged meanwhile. */
const PAUSED_PONG_MS = 10_000;
const PRESSURE_CHECK_MS = 500;

/** Room id -> the host's connection through HOST_PORT, which can stop reading it. */
const hostLinks = new Map<string, { pause(): void; resume(): void }>();
let pressureTimer: ReturnType<typeof setInterval> | null = null;

function guestBehind(guest: RelaySocket, limit: number): boolean {
	return guest.getBufferedAmount() > limit;
}

function pauseHost(room: Room): void {
	if (room.pausedAt !== null) return;
	const link = hostLinks.get(room.host.data.roomId);
	if (!link) return; // a host connected elsewhere (another computer): nothing to slow down
	link.pause();
	room.pausedAt = room.pongAt = Date.now();
	pressureTimer ??= setInterval(checkPressure, PRESSURE_CHECK_MS);
}

function resumeHost(room: Room): void {
	if (room.pausedAt === null) return;
	room.pausedAt = null;
	hostLinks.get(room.host.data.roomId)?.resume();
}

/** Resumes rooms whose guests caught up, keeps paused hosts from timing out, drops guests that stopped reading. */
function checkPressure(): void {
	const now = Date.now();
	let anyPaused = false;
	for (const room of rooms.values()) {
		if (room.pausedAt === null) continue;
		for (const guest of room.guests.values()) {
			const buffered = guest.getBufferedAmount();
			if (buffered < (guest.data.lastBuffered ?? Infinity)) guest.data.progressAt = now;
			guest.data.lastBuffered = buffered;
			if (buffered > GUEST_HIGH_BYTES && now - (guest.data.progressAt ?? now) > GUEST_STALL_MS) {
				console.warn(`[relay] guest stopped reading, dropping: room=${guest.data.roomId} peer=${guest.data.peerId} buffered=${buffered}`);
				guest.close(4008, "guest fell too far behind");
			}
		}
		if (![...room.guests.values()].some(g => guestBehind(g, GUEST_LOW_BYTES))) {
			resumeHost(room);
			continue;
		}
		anyPaused = true;
		if (now - room.pongAt >= PAUSED_PONG_MS) {
			room.host.pong();
			room.pongAt = now;
		}
	}
	if (!anyPaused && pressureTimer) {
		clearInterval(pressureTimer);
		pressureTimer = null;
	}
}

/**
 * HOST_PORT: a byte-for-byte loopback proxy to the relay, so the relay can stop reading a host's
 * socket (Bun's WebSocket server cannot pause one). The room comes from the upgrade request line.
 */
export function startHostPort(relayPort: number): void {
	const server = net.createServer(client => {
		const upstream = net.connect(relayPort, "127.0.0.1");
		let head = "";
		let roomId: string | null = null;
		let pausedByRelay = false;
		let upstreamFull = false;
		const sync = () => (pausedByRelay || upstreamFull ? client.pause() : client.resume());
		const link = {
			pause: () => {
				pausedByRelay = true;
				sync();
			},
			resume: () => {
				pausedByRelay = false;
				sync();
			},
		};
		client.on("data", chunk => {
			if (roomId === null && head.length < 4096) {
				head += chunk.toString("latin1");
				const line = /^GET \/r\/([A-Za-z0-9_-]{10,64})\?[^ ]*role=host[^ ]* HTTP/.exec(head);
				if (line) {
					roomId = line[1]!;
					hostLinks.set(roomId, link);
				}
			}
			if (!upstream.write(chunk)) {
				upstreamFull = true;
				sync();
			}
		});
		upstream.on("drain", () => {
			upstreamFull = false;
			sync();
		});
		upstream.pipe(client);
		const end = () => {
			if (roomId !== null && hostLinks.get(roomId) === link) hostLinks.delete(roomId);
			client.destroy();
			upstream.destroy();
		};
		client.on("close", end);
		upstream.on("close", end);
		client.on("error", () => {});
		upstream.on("error", () => {});
	});
	server.on("error", err => console.error(`세션용 릴레이 포트 ${HOST_PORT}를 열 수 없습니다: ${err.message}`));
	server.listen(HOST_PORT, "127.0.0.1");
}

/** Bun's `send` returns 0 when it drops a frame; a dropped snapshot chunk stalls the guest's join. */
function forward(ws: RelaySocket, message: Buffer): void {
	if (ws.send(message) === 0) {
		console.warn(`[relay] frame dropped: room=${ws.data.roomId} ${ws.data.role} peer=${ws.data.peerId} buffered=${ws.getBufferedAmount()}`);
	}
}

export const relayWebsocket: WebSocketHandler<SocketData> = {
	// The host pushes a whole session snapshot (tens of MB) over loopback at once while a remote
	// guest drains slowly. Bun's default 16 MB limit silently drops the rest, stalling the join at
	// N%; buffer generously and close (guest rejoins) rather than drop if a guest falls this far behind.
	backpressureLimit: 256 * 1024 * 1024,
	closeOnBackpressureLimit: true,
	maxPayloadLength: 64 * 1024 * 1024,
	open(ws) {
		const { roomId, role } = ws.data;
		if (role === "host") {
			if (rooms.has(roomId)) {
				ws.close(4009, "a host is already connected for this room");
				return;
			}
			rooms.set(roomId, { host: ws, guests: new Map(), nextPeerId: 1, pausedAt: null, pongAt: 0 });
			return;
		}
		const room = rooms.get(roomId);
		if (!room) {
			ws.close(4004, "no such room");
			return;
		}
		const peerId = room.nextPeerId++;
		ws.data.peerId = peerId;
		room.guests.set(peerId, ws);
		room.host.send(JSON.stringify({ t: "peer-joined", peer: peerId }));
	},
	message(ws, message) {
		if (typeof message === "string") return; // clients never send TEXT
		const room = rooms.get(ws.data.roomId);
		if (!room) return;
		if (message.byteLength < ENVELOPE_HEADER_LENGTH) return;
		const view = new DataView(message.buffer, message.byteOffset, ENVELOPE_HEADER_LENGTH);
		if (ws.data.role === "host") {
			if (room.host !== ws) return;
			const peerId = view.getUint32(0, false);
			if (peerId === 0) {
				for (const guest of room.guests.values()) {
					forward(guest, message);
					if (guestBehind(guest, GUEST_HIGH_BYTES)) pauseHost(room);
				}
			} else {
				const guest = room.guests.get(peerId);
				if (guest) {
					forward(guest, message);
					if (guestBehind(guest, GUEST_HIGH_BYTES)) pauseHost(room);
				}
			}
			return;
		}
		view.setUint32(0, ws.data.peerId, false);
		forward(room.host, message);
	},
	drain(ws) {
		// A guest caught up: its host may read on (checked here rather than waiting for the timer).
		if (ws.data.role !== "guest") return;
		const room = rooms.get(ws.data.roomId);
		if (room?.pausedAt != null && ![...room.guests.values()].some(g => guestBehind(g, GUEST_LOW_BYTES))) resumeHost(room);
	},
	close(ws) {
		const { roomId, role, peerId } = ws.data;
		const room = rooms.get(roomId);
		if (!room) return;
		if (role === "host") {
			// Rejected second host: the live room is not ours to tear down.
			if (room.host !== ws) return;
			rooms.delete(roomId);
			const closure = JSON.stringify({ t: "room-closed" });
			for (const guest of room.guests.values()) {
				guest.send(closure);
				guest.close(4001, "room closed");
			}
			room.guests.clear();
			return;
		}
		if (room.guests.delete(peerId)) {
			room.host.send(JSON.stringify({ t: "peer-left", peer: peerId }));
		}
		// The guest that held the host back may be the one leaving.
		if (room.pausedAt !== null && ![...room.guests.values()].some(g => guestBehind(g, GUEST_LOW_BYTES))) resumeHost(room);
	},
};

export const CLIENT_DIR = path.resolve(import.meta.dir, "collab-web");

// Keep the hashed guest assets intact across rebuilds. On phones the input
// bar reaches the screen edge; keep the 34px send target's center clear.
const guestLayout = `<style>
	html[data-deck-pane] { --guest-bottom: 0px; }
	.sh-composer { padding-bottom: max(16px, var(--guest-bottom, env(safe-area-inset-bottom, 0px))); }
	html[data-deck-pane] .sh-app { height: 100%; }
	@media (max-width: 640px), (pointer: coarse) {
		.sh-main { padding: 0; }
		.sh-panel { border-width: 1px 0 0; border-radius: 0; }
		.sh-composer { padding: 0; }
		.sh-composer-inner {
			border-width: 1px 0 0;
			border-radius: 0;
			padding-bottom: max(8px, calc(var(--home-inset, env(safe-area-inset-bottom, 0px)) - 17px));
		}
	}
</style>`;

function scanClientFiles(): Map<string, Blob> {
	const files = new Map<string, Blob>();
	// Not in the repository: a fresh install builds it from the update dialog.
	if (!fs.existsSync(CLIENT_DIR)) return files;
	for (const entry of fs.readdirSync(CLIENT_DIR, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = path.join(CLIENT_DIR, entry.name);
		if (entry.name === "index.html") {
			const html = fs.readFileSync(file, "utf8").replace("</head>", `${guestLayout}</head>`);
			files.set("/index.html", new Blob([html], { type: "text/html;charset=utf-8" }));
		} else files.set(`/${entry.name}`, Bun.file(file));
	}
	return files;
}

// Fixed file list: request paths never touch the filesystem directly.
let clientFiles = scanClientFiles();

/** Pick up a rebuilt client after `CLIENT_DIR` was swapped. */
export function reloadClientFiles(): void {
	clientFiles = scanClientFiles();
}

/** Guest client mount point; assets are referenced relatively (`./x.js`), so any prefix works. */
export const CLIENT_PATH = "/join/";

/**
 * Routes relay traffic: `/r/<roomId>` WebSocket upgrades and the guest client under CLIENT_PATH.
 * Both are unauthenticated by design (rooms are end-to-end encrypted; keys live in URL fragments).
 * Returns `null` for every other path so the caller can serve its own routes.
 */
export function handleRelay(req: Request, server: Server): Response | undefined | null {
	const url = new URL(req.url);
	const match = ROOM_PATH_RE.exec(url.pathname);
	if (match) {
		const role = url.searchParams.get("role");
		if (role !== "host" && role !== "guest") return new Response("not found", { status: 404 });
		const data: SocketData = { roomId: match[1]!, role, peerId: 0 };
		if (server.upgrade(req, { data })) return undefined;
		return new Response("websocket upgrade required", { status: 426 });
	}
	if (url.pathname === CLIENT_PATH.slice(0, -1)) {
		return new Response(null, { status: 308, headers: { Location: CLIENT_PATH } });
	}
	if (!url.pathname.startsWith(CLIENT_PATH)) return null;
	if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
	const name = `/${url.pathname.slice(CLIENT_PATH.length)}`;
	const file = clientFiles.get(name === "/" ? "/index.html" : name);
	if (!file) return new Response("not found", { status: 404 });
	const cache = HASHED_ASSET_RE.test(name)
		? "public, max-age=31536000, immutable"
		: name === "/" || name === "/index.html"
			? "no-cache"
			: "public, max-age=86400";
	return new Response(file, { headers: { "Cache-Control": cache, "Referrer-Policy": "no-referrer" } });
}
