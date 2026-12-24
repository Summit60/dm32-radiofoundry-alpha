// Normal programming transport from the previous Summit loader; session logging disabled.
const rfModules={};
rfModules.bytes=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Byte helpers shared by the flasher modules. Runs in browsers and in Node (site/tests).

const hex = (n, width = 8) => "0x" + (n >>> 0).toString(16).toUpperCase().padStart(width, "0");

function toHex(bytes) {
	let s = "";
	for (const b of bytes) s += b.toString(16).padStart(2, "0");
	return s;
}

function fromHex(s) {
	const out = new Uint8Array(s.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(2 * i, 2), 16);
	return out;
}

async function sha256(bytes) {
	return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

const u32le = (b, off) => (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
const u16le = (b, off) => b[off] | (b[off + 1] << 8);
const u16be = (b, off) => (b[off] << 8) | b[off + 1];

function le32(n) {
	return new Uint8Array([n & 0xFF, (n >>> 8) & 0xFF, (n >>> 16) & 0xFF, (n >>> 24) & 0xFF]);
}

function be32(n) {
	return new Uint8Array([(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF]);
}

function concat(...parts) {
	const n = parts.reduce((a, p) => a + p.length, 0);
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

function filled(n, value = 0xFF) {
	return new Uint8Array(n).fill(value);
}

function startsWith(bytes, ascii) {
	for (let i = 0; i < ascii.length; i++) if (bytes[i] !== ascii.charCodeAt(i)) return false;
	return true;
}

function equal(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

let crcTable = null;
function crc32(bytes, crc = 0) {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
	}
	crc = ~crc >>> 0;
	for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
	return ~crc >>> 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ascii = (bytes) => new TextDecoder("latin1").decode(bytes);

return {hex,toHex,fromHex,sha256,u32le,u16le,u16be,le32,be32,concat,filled,startsWith,equal,crc32,sleep,ascii};
})();
rfModules.diag={wire:()=>{},note:()=>{}};
rfModules.adapter=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The USB device the page talks to, for error reports and the flash log: a Web Serial port gives only its USB vendor
// and product ids (getInfo()), from which the chip is named; a WebUSB device (the bootloader) also its product string.
// No serial numbers. No DOM here, so the Node tests can use it.

const CH340_VID = 0x1A86;

// USB vendor id -> the USB-serial chip family the programming cables use. RT Systems (2100) puts FTDI chips in its
// cables under its own vendor id: Windows binds them to FTDI's driver
const CHIPS = new Map([[0x0403, "FTDI"], [CH340_VID, "CH340"], [0x10C4, "CP210x"], [0x067B, "PL2303"], [0x2100, "FTDI"]]);
// The vendor ids a port chooser offers for programming cables. One list for every page: a cable a chooser leaves out
// can't be picked, whatever the other pages do
const CABLE_VIDS = [...CHIPS.keys()];
// Adapters matched by exact VID/PID (0x1209 is the shared pid.codes VID, so AIOC matches its own PID only)
const AIOC = { vid: 0x1209, pid: 0x7388 };
const CABLE_FILTERS = [...CABLE_VIDS.map((usbVendorId) => ({ usbVendorId })), { usbVendorId: AIOC.vid, usbProductId: AIOC.pid }];
// Whether a vendor id's cables speak FTDI's protocol (WebUSB drives them itself, usbserial.js), under FTDI's own id or not
const isFtdi = (vid) => CHIPS.get(vid) === "FTDI";
// the radio's own USB serial port (RadioFoundry, the stub and the open-firmware CPS all enumerate with it)
const RADIO_USB = { vid: 0x1FC9, pid: 0x0094 };

const id16 = (n) => (Number.isInteger(n) && n >= 0 && n <= 0xFFFF ? n : null);

function chipOf(vid, pid) {
	if (vid === RADIO_USB.vid && pid === RADIO_USB.pid) return "radio USB";
	if (vid === AIOC.vid && pid === AIOC.pid) return "AIOC";
	return CHIPS.get(vid) || (vid === null ? "" : "other");
}

// A Web Serial port's getInfo(): {vid, pid, chip, product: ""}, or null without ids (a Bluetooth or built-in port)
function fromSerialInfo(info) {
	const vid = id16(info?.usbVendorId), pid = id16(info?.usbProductId);
	if (vid === null) return null;
	return { vid, pid, chip: chipOf(vid, pid), product: "" };
}

// A WebUSB device: {vid, pid, chip, product}
function fromUsbDevice(dev) {
	const vid = id16(dev?.vendorId), pid = id16(dev?.productId);
	if (vid === null) return null;
	return { vid, pid, chip: vid === 0x0483 && pid === 0xDF11 ? "DFU bootloader" : chipOf(vid, pid), product: String(dev.productName || "").slice(0, 64) };
}

const isCh340 = (a) => a?.vid === CH340_VID;

// A Web Serial port's getInfo() names one of the programming cables' USB-serial chips
const usbSerialChip = (info) => CHIPS.has(id16(info?.usbVendorId));

// One short line: "1a86:7523 CH340"
function describe(a) {
	if (!a) return "";
	const x = (n) => (n === null || n === undefined ? "????" : n.toString(16).padStart(4, "0"));
	return `${x(a.vid)}:${x(a.pid)} ${a.chip}${a.product ? ` '${a.product}'` : ""}`.trim();
}

return {usbSerialChip,CABLE_FILTERS,isFtdi};
})();
rfModules.usbserial=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Web Serial's port API over WebUSB, for browsers whose navigator.serial lists no USB ports: Chrome on Android offers
// Bluetooth serial ports only (bench 2026-11-01, Chrome 156), while its WebUSB reaches the same devices. The page
// drives the device itself: CDC-ACM (USB CDC PSTN subclass 1.2: SET_LINE_CODING, SET_CONTROL_LINE_STATE) and FTDI
// (FTDI AN232B-05 baud divisors, a 2-byte modem status at the start of every bulk IN packet). serialApi() is what
// pages call in place of navigator.serial; SerialStream (link.js) takes either kind of port.

const { isFtdi }=rfModules["adapter"];

const FTDI = 0x0403;

// CDC class requests (PSTN 1.2, 6.3)
const SET_LINE_CODING = 0x20;
const SET_CONTROL_LINE_STATE = 0x22;
const DTR_RTS = 0x03;
const LINES_OFF = 0x00;

// FTDI vendor requests (host to device, vendor type, device recipient)
const SIO_RESET = 0x00;
const SIO_MODEM_CTRL = 0x01;
const SIO_SET_FLOW_CTRL = 0x02;
const SIO_SET_BAUD_RATE = 0x03;
const SIO_SET_DATA = 0x04;
const SIO_SET_LATENCY_TIMER = 0x09;	// wValue: ms
const FTDI_DTR_RTS_ON = 0x0303;		// high byte: which lines to change, low byte: their levels
const FTDI_DTR_RTS_OFF = 0x0300;
const FTDI_8N1 = 0x0008;
// The chip holds received bytes for its latency timer, 16 ms by default, before it sends a bulk IN packet: on a link
// of requests and answers that is most of each round trip (a 64-byte debug link ping: 32 ms at 16, 17 ms at 1). At
// 2 ms an idle cable's status-only packets stay at 500 a second for the reads kept queued below
const FTDI_LATENCY_MS = 2;

const READ_SIZE = 4096;			// bytes asked per bulk IN transfer
const READS_IN_FLIGHT = 4;		// bulk IN transfers kept queued on the device
const READ_AHEAD = 64;			// chunks read ahead of a page that is slow to take them
const WRITE_STALLS = 3;			// bulk OUT stalls cleared and retried before a write fails

// Web Serial on Android can't reach a USB device; WebUSB can. Desktop Chrome keeps its own Web Serial (the OS driver,
// vendor chips this file doesn't know).
function usbSerialNeeded(nav = globalThis.navigator) {
	return !!nav?.usb && /Android/i.test(nav.userAgentData?.platform || nav.userAgent || "");
}

// The screen stays on while a port is open: a phone that turns it off puts the page in the background. A wake lock
// ends when the page is hidden, so it is taken again when the page comes back.
let wakeLock = null, openPorts = 0;
async function holdScreen() {
	if (!openPorts || wakeLock || globalThis.document?.visibilityState !== "visible") return;
	try {
		wakeLock = await navigator.wakeLock?.request("screen");
		wakeLock?.addEventListener("release", () => { wakeLock = null; });
	} catch { /* refused (battery saver): the notice still says it */ }
}
let watching = false;
function portOpened() {
	if (!watching && typeof globalThis.document?.addEventListener === "function") {
		document.addEventListener("visibilitychange", holdScreen);
		watching = true;
	}
	openPorts++;
	holdScreen();
}
function portClosed() {
	if (--openPorts > 0) return;
	openPorts = 0;
	wakeLock?.release().catch(() => {});
	wakeLock = null;
}

// FTDI's baud divisor (AN232B-05): 3 MHz over the rate in eighths, the fraction coded in 3 bits split over wValue
// bits 14-15 and wIndex bit 0. 3 and 2 Mbaud have their own codes.
function ftdiDivisor(baud) {
	const eighths = Math.round(24000000 / baud);
	if (eighths <= 8) return { value: 0, index: 0 };
	if (eighths <= 12) return { value: 1, index: 0 };
	const frac = [0, 3, 2, 4, 1, 5, 6, 7][eighths & 7];
	return { value: ((eighths >> 3) & 0x3FFF) | ((frac & 3) << 14), index: frac >> 2 };
}

function lineCoding(baud) {
	const b = new Uint8Array(7);
	new DataView(b.buffer).setUint32(0, baud, true);
	b[6] = 8;			// 1 stop bit, no parity, 8 data bits
	return b;
}

// FTDI bulk IN: each max-packet-sized piece starts with 2 modem status bytes
function ftdiPayload(data, packetSize) {
	const out = [];
	for (let i = 0; i < data.length; i += packetSize) out.push(data.subarray(i + 2, Math.min(i + packetSize, data.length)));
	const n = out.reduce((a, p) => a + p.length, 0);
	const r = new Uint8Array(n);
	let o = 0;
	for (const p of out) { r.set(p, o); o += p.length; }
	return r;
}

const bulk = (alt, dir) => alt.endpoints.find((e) => e.type === "bulk" && e.direction === dir);

// The interfaces and endpoints a device's serial function uses, or null when it has none this file drives
function serialLayout(device) {
	const ifaces = device.configuration?.interfaces || [];
	if (isFtdi(device.vendorId)) {
		const alt = ifaces[0]?.alternates[0];
		if (!alt || !bulk(alt, "in") || !bulk(alt, "out")) return null;
		return { kind: "ftdi", claim: [ifaces[0].interfaceNumber], data: ifaces[0].interfaceNumber, alt: alt.alternateSetting,
			in: bulk(alt, "in"), out: bulk(alt, "out"), control: 0 };
	}
	// CDC-ACM: a communication interface (class 2, subclass 2) and the data interface (class 10) with both bulk ends.
	// WebUSB doesn't show the union descriptor that pairs them; the data interface right after the communication one
	// (as an interface association groups them) comes first, so a composite device's other data interface isn't taken
	const comm = ifaces.find((i) => i.alternates.some((a) => a.interfaceClass === 2 && a.interfaceSubclass === 2));
	const next = comm && ifaces.find((i) => i.interfaceNumber === comm.interfaceNumber + 1);
	for (const i of next ? [next, ...ifaces.filter((x) => x !== next)] : ifaces) {
		const alt = i.alternates.find((a) => a.interfaceClass === 10 && bulk(a, "in") && bulk(a, "out"));
		if (comm && alt) return { kind: "acm", claim: [comm.interfaceNumber, i.interfaceNumber], data: i.interfaceNumber,
			alt: alt.alternateSetting, in: bulk(alt, "in"), out: bulk(alt, "out"), control: comm.interfaceNumber };
	}
	return null;
}

class UsbSerialPort {
	constructor(device) {
		this.device = device;
		this.readable = null;
		this.writable = null;
		this.isOpen = false;
		this.held = false;	// counted in openPorts (the wake lock)
	}

	getInfo() { return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId }; }

	// As Web Serial: open() on an open port is an InvalidStateError (SerialStream.open closes it and opens again). A
	// failure part way leaves the device closed, so trying again starts clean.
	async open({ baudRate = 115200 } = {}) {
		if (this.isOpen) throw new DOMException("The port is already open.", "InvalidStateError");
		const d = this.device;
		let l = null;
		try {
			if (!d.opened) await d.open();
			if (!d.configuration) await d.selectConfiguration(1);
			l = serialLayout(d);
			if (!l) throw new DOMException("Not a serial device this page can drive.", "NotSupportedError");
			// Android's kernel driver (cdc_acm) holds the interfaces: claiming takes them over
			for (const n of l.claim) await d.claimInterface(n);
			if (l.alt) await d.selectAlternateInterface(l.data, l.alt);
			if (l.kind === "ftdi") await this.ftdiSetup(baudRate);
			else await this.acmSetup(l, baudRate);
		} catch (e) {
			for (const n of l?.claim || []) { try { await d.releaseInterface(n); } catch { /* not claimed */ } }
			try { await d.close(); } catch { /* gone */ }
			throw e;
		}
		this.layout = l;
		this.closing = false;
		this.isOpen = true;
		this.readable = this.makeReadable(l);
		this.writable = new WritableStream({ write: (chunk) => this.send(l, chunk) });
		this.held = true;
		portOpened();
	}

	// A bulk OUT transfer can end short or stall; the rest is sent again, never skipped: a dropped byte in a codeplug or
	// firmware write is a corrupt radio
	async send(l, chunk) {
		const d = this.device;
		let data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength);
		let stalls = 0;
		while (data.length) {
			const r = await d.transferOut(l.out.endpointNumber, data);
			const n = r.bytesWritten ?? (r.status === "ok" ? data.length : 0);
			data = data.subarray(n);
			if (r.status === "stall" && stalls++ < WRITE_STALLS) { await d.clearHalt("out", l.out.endpointNumber); continue; }
			if (r.status !== "ok") throw new DOMException(`USB write ${r.status}`, "NetworkError");
			if (!n && data.length) throw new DOMException("USB write sent nothing", "NetworkError");
		}
	}

	acmSetup(l, baud) {
		return this.acmLines(l, DTR_RTS, lineCoding(baud));
	}

	async acmLines(l, lines, coding = null) {
		const setup = (request, value) => ({ requestType: "class", recipient: "interface", request, value, index: l.control });
		if (coding) await this.device.controlTransferOut(setup(SET_LINE_CODING, 0), coding);
		await this.device.controlTransferOut(setup(SET_CONTROL_LINE_STATE, lines));
	}

	ftdiOut(request, value, index = 0) {
		return this.device.controlTransferOut({ requestType: "vendor", recipient: "device", request, value, index });
	}

	ftdiModem(lines) { return this.ftdiOut(SIO_MODEM_CTRL, lines); }

	async ftdiSetup(baud) {
		const div = ftdiDivisor(baud);
		await this.ftdiOut(SIO_RESET, 0);
		await this.ftdiOut(SIO_SET_BAUD_RATE, div.value, div.index);
		await this.ftdiOut(SIO_SET_DATA, FTDI_8N1);
		await this.ftdiOut(SIO_SET_FLOW_CTRL, 0);
		await this.ftdiModem(FTDI_DTR_RTS_ON);
		// A cable that refuses it still works, at the default 16 ms
		try { await this.ftdiOut(SIO_SET_LATENCY_TIMER, FTDI_LATENCY_MS); } catch { /* stays at 16 ms */ }
	}

	// Bulk IN transfers stay queued on the device whether or not the page is reading: an FTDI chip keeps 256 bytes,
	// 22 ms at 115200 baud, and drops the rest when no transfer is pending (frame checksum errors in a backup over a cable
	// from a phone whose tab went to the background, 2026-11-01). Transfers on one endpoint complete in order. An empty
	// result (an FTDI status-only packet) is skipped; a stall is cleared and read on, anything else ends the stream.
	makeReadable(l) {
		const d = this.device;
		const pending = [];
		const submit = () => pending.push(d.transferIn(l.in.endpointNumber, READ_SIZE).then((r) => ({ r }), (e) => ({ e })));
		const stream = new ReadableStream({
			start: () => { for (let i = 0; i < READS_IN_FLIGHT; i++) submit(); },
			pull: async (ctl) => {
				for (;;) {
					const { r, e } = await pending.shift();
					if (e) {
						if (this.closing) return ctl.close();
						// as Web Serial after a fatal error: no readable, so a reader loop ends instead of reading on
						if (this.readable === stream) this.readable = null;
						return ctl.error(new DOMException(String(e?.message || e), "NetworkError"));
					}
					if (r.status === "stall") await d.clearHalt("in", l.in.endpointNumber);
					submit();
					if (r.status !== "ok" || !r.data) continue;
					let data = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
					if (l.kind === "ftdi") data = ftdiPayload(data, l.in.packetSize);
					if (data.length) return ctl.enqueue(data.slice());
				}
			},
		}, { highWaterMark: READ_AHEAD });
		return stream;
	}

	// As Web Serial: a port whose readable or writable is locked (a reader or writer still holds it) refuses to close,
	// so another SerialStream reading it isn't cut off. DTR and RTS drop as when an OS driver closes the port: the
	// radio sees the host go. Releasing the interfaces ends a pending transferIn, which closes the readable (closing
	// set first).
	async close() {
		if (this.readable?.locked || this.writable?.locked) throw new DOMException("A stream of the port is locked.", "InvalidStateError");
		if (!this.isOpen) return;
		const l = this.layout, d = this.device;
		this.closing = true;
		this.isOpen = false;
		this.readable = null;
		this.writable = null;
		if (this.held) { this.held = false; portClosed(); }
		try {
			if (l.kind === "ftdi") await this.ftdiModem(FTDI_DTR_RTS_OFF);
			else await this.acmLines(l, LINES_OFF);
		} catch { /* gone */ }
		for (const n of l.claim) { try { await d.releaseInterface(n); } catch { /* gone */ } }
		try { await d.close(); } catch { /* gone */ }
	}
}

// One port object per device, so a page comparing ports (granted before, picked again) sees the same one
const ports = new WeakMap();
const portOf = (device) => {
	if (!ports.has(device)) ports.set(device, new UsbSerialPort(device));
	return ports.get(device);
};

// Web Serial filters ({usbVendorId, usbProductId}) as WebUSB ones ({vendorId, productId})
const usbFilters = (filters = []) =>
	filters.filter((f) => f.usbVendorId !== undefined).map((f) => (f.usbProductId === undefined
		? { vendorId: f.usbVendorId } : { vendorId: f.usbVendorId, productId: f.usbProductId }));

const usbSerial = {
	async requestPort({ filters } = {}) {
		return portOf(await navigator.usb.requestDevice({ filters: usbFilters(filters) }));
	},
	async getPorts() {
		return (await navigator.usb.getDevices()).map(portOf);
	},
};

// navigator.serial, or the WebUSB stand-in where Web Serial can't reach USB devices
function serialApi() {
	return usbSerialNeeded() ? usbSerial : navigator.serial;
}

return {serialApi,usbSerialNeeded,UsbSerialPort};
})();
rfModules.lz4=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// LZ4 blocks (the open LZ4 block format): the decoder for the sectors the C7000 stub sends compressed, a port of
// lz4_block() in stub/stubtool.py, and a small greedy encoder (stubtool's lz4_encode) for the simulated radio and the
// fast codeplug protocol. Both take an optional dictionary: bytes as if just before the block, which matches may reach
// into (a patch block, docs/spec/cps-fast.md 3.7).

class Lz4Error extends Error {}

// Decode one block to exactly `size` bytes
function decodeBlock(src, size, dict = null) {
	const dn = dict ? dict.length : 0;
	const out = new Uint8Array(dn + size);
	if (dn) out.set(dict);
	size += dn;
	let i = 0, o = dn;
	const n = src.length;
	const ext = (v) => {
		for (;;) {
			if (i >= n) throw new Lz4Error("truncated LZ4 block");
			const b = src[i++];
			v += b;
			if (b !== 255) return v;
		}
	};
	while (i < n) {
		const tok = src[i++];
		let lit = tok >> 4;
		if (lit === 15) lit = ext(lit);
		if (i + lit > n || o + lit > size) throw new Lz4Error("corrupt LZ4 block");
		out.set(src.subarray(i, i + lit), o);
		i += lit;
		o += lit;
		if (i >= n) break;
		if (i + 2 > n) throw new Lz4Error("truncated LZ4 block");
		const off = src[i] | (src[i + 1] << 8);
		i += 2;
		let ml = tok & 15;
		if (ml === 15) ml = ext(ml);
		ml += 4;
		if (off === 0 || off > o || o + ml > size) throw new Lz4Error("corrupt LZ4 block");
		for (let k = 0; k < ml; k++, o++) out[o] = out[o - off];
	}
	if (o !== size) throw new Lz4Error(`LZ4 block decodes to ${o - dn} bytes, wanted ${size - dn}`);
	return dn ? out.subarray(dn) : out;
}

// Encode src. With a dictionary each 4-byte key keeps its last few places and the longest match wins; without, the
// last place only (as the radio's encoder)
function encodeBlock(src, dict = null) {
	const dn = dict ? dict.length : 0;
	let buf = src;
	if (dn) {
		buf = new Uint8Array(dn + src.length);
		buf.set(dict);
		buf.set(src, dn);
	}
	const ways = dn ? 4 : 1;
	const out = [];
	const seen = new Map();
	let ip = 0, anchor = 0;
	const n = src.length;
	const ext = (v) => {
		while (v >= 255) {
			out.push(255);
			v -= 255;
		}
		out.push(v);
	};
	const keyAt = (a) => (buf[a] | (buf[a + 1] << 8) | (buf[a + 2] << 16) | (buf[a + 3] << 24)) >>> 0;
	const remember = (key, at) => {
		const l = seen.get(key);
		if (!l) seen.set(key, [at]);
		else {
			l.push(at);
			if (l.length > ways) l.shift();
		}
	};
	const literals = (from, to) => { for (let k = from; k < to; k++) out.push(src[k]); };
	for (let a = 0; a + 3 < dn; a++) remember(keyAt(a), a);
	while (n >= 13 && ip <= n - 12) {
		const at = dn + ip, key = keyAt(at);
		let best = 0, bref = 0;
		const l = seen.get(key) || [];
		for (let j = l.length - 1; j >= 0; j--) {
			const ref = l[j];
			if (at - ref >= 65536) continue;
			let ml = 4;
			while (ip + ml < n - 5 && buf[ref + ml] === buf[at + ml]) ml++;
			if (ml > best) {
				best = ml;
				bref = ref;
			}
		}
		remember(key, at);
		if (best) {
			const lit = ip - anchor;
			out.push((Math.min(lit, 15) << 4) | Math.min(best - 4, 15));
			if (lit >= 15) ext(lit - 15);
			literals(anchor, ip);
			out.push((at - bref) & 0xFF, (at - bref) >> 8);
			if (best - 4 >= 15) ext(best - 19);
			if (dn) for (let k = 1; k < best; k++) if (ip + k <= n - 12) remember(keyAt(at + k), at + k);
			ip += best;
			anchor = ip;
			continue;
		}
		ip++;
	}
	const lit = n - anchor;
	out.push(Math.min(lit, 15) << 4);
	if (lit >= 15) ext(lit - 15);
	literals(anchor, n);
	return Uint8Array.from(out);
}

return {decodeBlock};
})();
rfModules.protect=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Protected flash regions: the one check every write in the web flasher makes first. A board's [[flash.protect]]
// (docs/dev/board-registry.md, "Protected regions"; data/flash-boards.json boards[id].protect) lists the factory data
// nothing may erase or write, the calibration first. Each entry is {mem, start, end, what}: the memory ("progmem",
// "data", "nand", "secreg") and an offset range in it, progmem from the platform's flash base. A write that overlaps
// one is refused before anything is erased (check); a restore of a whole memory writes around them (carve). The same
// rules as tools/rfoundry/rfoundry/protect.py.

const NAMES = { progmem: "program memory", data: "data memory", nand: "NAND", secreg: "security registers" };

class ProtectedError extends Error {
	constructor(message, regions) {
		super(message);
		this.name = "ProtectedError";
		this.code = "protected";
		this.regions = regions;
	}
}

const hex = (x) => "0x" + x.toString(16).toUpperCase();
const describe = (p) => `${NAMES[p.mem]} ${hex(p.start)}-${hex(p.end)}, ${p.what}`;

// The entries of mem that overlap [start, end)
function overlapping(protect, mem, start, end) {
	if (!(mem in NAMES)) throw new Error(`unknown memory ${mem}`);
	return (protect || []).filter((p) => p.mem === mem && p.start < end && start < p.end);
}

// Throws ProtectedError when [start, end) of mem overlaps a protected region
function check(protect, mem, start, end, action = "write") {
	const hit = overlapping(protect, mem, start, end);
	if (hit.length) {
		throw new ProtectedError(`refusing to ${action} ${NAMES[mem]} ${hex(start)}-${hex(end)}: it overlaps a protected region ` +
			`(${hit.map(describe).join("; ")}). Nothing was written`, hit);
	}
}

// Refuses a whole-chip erase of a memory with any protected region
function checkWhole(protect, mem) {
	const hit = (protect || []).filter((p) => p.mem === mem);
	if (hit.length) throw new ProtectedError(`refusing to erase the whole ${NAMES[mem]}: it holds protected regions (${hit.map(describe).join("; ")})`, hit);
}

// [start, end) without mem's protected regions: [[lo, hi]] in order, the pieces a restore writes
function carve(protect, mem, start, end) {
	const out = [];
	let at = start;
	for (const p of overlapping(protect, mem, start, end).sort((a, b) => a.start - b.start)) {
		if (p.start > at) out.push([at, p.start]);
		at = Math.max(at, p.end);
	}
	if (at < end) out.push([at, end]);
	return out;
}

return {check,overlapping};
})();
rfModules.link=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// Talking to a radio that runs RadioFoundry, over its USB serial port (WebSerial): the debug link (docs/spec/debuglink.md:
// VERSION, INFO_CHIP, READ_MEM) and the open-firmware CPS reads (docs/spec/open-firmware-cps.md 2.1 and 3: area 1 the
// SPI flash, 5 the MCU flash, 9 the radio info, 10 the flash security registers). Read only, apart from the CPS
// codeplug writes restore uses (X 1-3), which the radio limits to the codeplug areas, and HWOPT SET for a hardware
// option an install learned (origversion.js).

const { be32, concat, le32, sleep, u16be, u16le, u32le, toHex }=rfModules["bytes"];
const { wire, note }=rfModules["diag"];
const { serialApi, usbSerialNeeded, UsbSerialPort }=rfModules["usbserial"];
const { usbSerialChip, CABLE_FILTERS }=rfModules["adapter"];


const RFOUNDRY_USB = { usbVendorId: 0x1FC9, usbProductId: 0x0094 };
// USB-serial chips found in programming cables (adapter.js CHIPS + AIOC; tools/serial_loader.py USB_SERIAL has them by
// product id too), for the port chooser on radios that talk over their programming cable
const CABLES = CABLE_FILTERS;
// The same radio as a USB network adapter (CDC-NCM, docs/spec/usb-network.md 1): no serial port, and the OS network
// driver owns the interfaces, so a page can only see that it is there (WebUSB lists it without claiming it) and ask
// it for the serial port (netmode.js)
const RFOUNDRY_NET = { vendorId: 0x1FC9, productId: 0x0096 };
const SOF1 = 0xA5, SOF2 = 0x5A;
const CMD = { PING: 0x01, VERSION: 0x02, GET_VIEW: 0x09, INFO_CHIP: 0x0B, READ_MEM: 0x0C, STORAGE: 0x0F, HWOPT: 0x21, SUPPORT: 0x25, SATELLITE: 0x26 };
// The status a command not built in, or with nothing to act on, answers (debuglink.md 2)
const DL_UNAVAILABLE = 4;

class LinkError extends Error {}

// A fault of the programming cable itself (its USB-serial adapter, its driver, its wiring), told from a radio that
// doesn't answer, so the page can say what to do about the cable. code: "stalled" (the adapter or its driver stopped
// taking data, or never opened), "noise" (data keeps coming that nothing asked for), "dropped" (the cable left the
// computer's USB)
class CableError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "CableError";
		this.code = code;
	}
}

// The browser's chooser closed with no device picked (Cancel): nothing was tried, so nothing failed
const noDeviceChosen = (e) => browserErrorKey(e) === "flash.err.no_device";

// The flash.err.* text for one of the browser's own USB or serial errors (a DOMException, by name), or null. The
// browser's words ("Failed to open serial port.") say little; every tool shows what to do, with them after it
function browserErrorKey(e) {
	const raw = e?.message || String(e);
	switch (e?.name) {
	case "NotFoundError": return /disconnect/i.test(raw) ? "flash.err.disconnected" : "flash.err.no_device";
	// "Access denied" on opening a USB device is the device's driver or another program (Windows without WinUSB), not the page
	// "Must be handling a user gesture": the port chooser opens only on a click, and the click was spent on an earlier wait
	// (a lost port closing, a slow check): clicking again works
	case "SecurityError": return /access denied/i.test(raw) ? "flash.err.usb_busy" : /user gesture/i.test(raw) ? "flash.err.gesture" : "flash.err.security";
	case "InvalidStateError": return "flash.err.port_open";
	case "NotAllowedError": return "flash.err.not_allowed";
	case "NetworkError": return /open serial port/i.test(raw) ? "flash.err.port_busy" : /claim|access denied/i.test(raw) ? "flash.err.usb_busy" : "flash.err.connection_lost";
	case "BufferOverrunError": case "BreakError": case "FramingError": case "ParityError": return "flash.err.connection_lost";
	// usbserial.js on a USB-serial chip it has no driver for (CH340, CP210x, PL2303)
	case "NotSupportedError": return /serial device this page/i.test(raw) ? "flash.err.usb_chip" : null;
	default: return null;
	}
}

// Web Serial, or WebUSB standing in for it where Web Serial reaches no USB device (usbserial.js)
const serialSupported = () => typeof navigator !== "undefined" && ("serial" in navigator || usbSerialNeeded());

// CRC-16/CCITT-FALSE
function crc16(data, crc = 0xFFFF) {
	for (const b of data) {
		crc ^= b << 8;
		for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
	}
	return crc;
}

function frame(cmd, seq, payload = new Uint8Array(0)) {
	const body = concat(new Uint8Array([cmd, seq, payload.length & 0xFF, payload.length >> 8]), payload);
	const c = crc16(body);
	return concat(new Uint8Array([SOF1, SOF2]), body, new Uint8Array([c & 0xFF, c >> 8]));
}

// [{cmd, seq, payload, end}] for each complete, CRC-valid frame in buf
function parseFrames(buf) {
	const out = [];
	let i = 0;
	while (i + 8 <= buf.length) {
		if (buf[i] !== SOF1 || buf[i + 1] !== SOF2) { i++; continue; }
		const n = u16le(buf, i + 4);
		const e = i + 8 + n;
		if (e > buf.length) break;
		const body = buf.subarray(i + 2, i + 6 + n);
		if (u16le(buf, i + 6 + n) === crc16(body)) {
			out.push({ cmd: buf[i + 2], seq: buf[i + 3], payload: buf.slice(i + 6, i + 6 + n), end: e });
			i = e;
		} else i++;
	}
	return out;
}

function parseKv(text) {
	const out = {};
	for (const line of text.split("\n")) {
		const k = line.indexOf("=");
		if (k > 0) out[line.slice(0, k).trim()] = line.slice(k + 1).trim();
	}
	return out;
}

// A byte stream with a receive buffer: WebSerial in the browser, fake.js in tests and the simulator.
// Web Serial's non-fatal read errors: the reader ends, port.readable is a new stream. They never end the reading: a
// programming cable on a radio that is switched off sees a break after break for as long as it stays off (hundreds
// while the user power-cycles it for the boot ROM), and a cap on them once stopped the reading for good with the radio
// still there, so every later reply went unread. From GLITCH_BURST errors in a row without data, the loop waits
// GLITCH_PAUSE ms before the next reader, so a line that keeps erroring can't spin it, and only every GLITCH_NOTE-th
// error goes to the log.
const SOFT_READ_ERRORS = new Set(["FramingError", "ParityError", "BreakError", "BufferOverrunError"]);
const GLITCH_BURST = 20, GLITCH_PAUSE = 20, GLITCH_NOTE = 100;
// How long the port may take to open, and to take a write (plus the write's time on the line), in ms. A healthy
// adapter does both at once; one whose driver hangs never does, and the page would wait on it forever. A tab the
// browser froze meanwhile gets LATE_GRACE more, so its timer can't win against a write that did finish.
const limits = { open: 10000, write: 5000, sendCheck: 1500 };
// The send check a programming cable gets as it opens (sendsData): this many bytes of 0xFF, through a port opened with a
// buffer of SEND_CHECK_CHUNK, must leave within their time on the line plus limits.sendCheck. An adapter whose sending
// side hung takes about 1-3 KB into the system's queue and then nothing more, while its receiving side still works, so
// the radio's greeting arrives and none of the answers leave. The page opens its port with a 64 KB buffer, where every
// write the page makes is taken at once, so only a write larger than all the queues together shows it. 0xFF holds the
// line low for its start bit only: the least a radio that senses PTT on that line can see
const SEND_CHECK_BYTES = 8192, SEND_CHECK_CHUNK = 256;
// A port is closed only once what was written to it has had its time on the line, plus OUT_SETTLE ms for the adapter's
// own FIFO, and never later than OUT_WAIT_MAX ms. A Prolific adapter on macOS whose port was closed with data still
// going out took no data at all from then on, through every later open, until it was unplugged (that is how a cable
// "got stuck" after the boot ROM wait, which keeps answers going out). No drain call does this: see sendsData
const OUT_SETTLE = 150, OUT_WAIT_MAX = 3000;
const PACE_CHUNK = 128;	// bytes per paced write: a burst at the cable's own rate stays in the radio's FIFOs
// ms the bytes take on the line at baudRate (8N1: 10 bits a byte)
const lineMs = (bytes, baudRate) => Math.ceil((bytes * 10 * 1000) / (baudRate || 115200));
const LATE_GRACE = 500;
const LATE = Symbol("late");
// p's result, or LATE when it takes longer than ms; p is never left as an unhandled rejection
async function within(p, ms) {
	let timer;
	p.catch(() => {});
	const late = new Promise((r) => { timer = setTimeout(() => r(LATE), ms); });
	try {
		const first = await Promise.race([p, late]);
		return first !== LATE ? first : await Promise.race([p, sleep(LATE_GRACE).then(() => LATE)]);
	} finally {
		clearTimeout(timer);
	}
}

class SerialStream {
	constructor(port) {
		this.port = port;
		this.buf = new Uint8Array(0);
		this.closed = false;
		this.lost = false;	// the pump ended without close(): the device is gone
		this.fault = null;	// a CableError that ended the writing: every later write fails with it at once
		this.passHome = null;	// the rate to go back to when a stub's pass-through ends (stub.js passRate)
		this.pace = 0;	// bit/s the writes stay under while a stub passes the cable through (stub.js passRate); 0: none
		this.lineErrors = 0;	// framing, parity and overrun errors and breaks since the port opened
		// what came in since the port opened, for a report when nothing answered as expected (silence())
		this.received = 0;
		this.first = new Uint8Array(0);
		this.outUntil = 0;	// Date.now() by which everything written so far has left (close waits for it)
	}

	static async request() {
		const port = await serialApi().requestPort({ filters: [RFOUNDRY_USB] });
		return SerialStream.open(port);
	}

	// Any serial port (USB-serial programming cables on radios without USB)
	static async requestAny() {
		return SerialStream.open(await serialApi().requestPort());
	}

	// Chrome's default 255 byte buffer stops the USB reads whenever the page is busy for a moment; the radio gives up
	// on a reply the host doesn't take for a while (drivers/usb/usb_device.c), so a 2 KB read could lose its tail
	// A USB-serial programming cable gets the send check first (sendsData): one whose adapter takes no data fails here,
	// as a cable fault, instead of in a later step as a radio that never answers
	static async open(port, baudRate = 115200) {
		const opening = (p) => within(p, limits.open).then((r) => {
			if (r !== LATE) return;
			note("serial port did not open", `${limits.open} ms`);
			throw new CableError("stalled", `the port did not open within ${Math.round(limits.open / 1000)} s`);
		});
		const openFresh = async (opts) => {
			try {
				await opening(port.open(opts));
			} catch (e) {
				// still open from an earlier connection of this page (the user picked the same radio again): closed and
				// opened afresh, so its settings are these
				if (e?.name !== "InvalidStateError") throw e;
				// a port another stream of this page is reading stays as it is: close() refuses it, and the error stands
				try { await port.close(); } catch { throw e; }
				note("serial port was still open: closed and opened again");
				await opening(port.open(opts));
			}
		};
		if (usbSerialChip(port.getInfo?.()) && !(port instanceof UsbSerialPort)) {
			await openFresh({ baudRate, bufferSize: SEND_CHECK_CHUNK });
			let sent;
			try {
				sent = await sendsData(port, baudRate);
			} finally {
				try {
					if ((await within(port.close(), limits.write)) === LATE) note("serial port did not close after the send check", `${limits.write} ms`);
				} catch (e) { note("serial port did not close after the send check", String(e?.message || e)); }
			}
			if (!sent.ok) {
				note("serial send check failed", `${sent.bytes} of ${SEND_CHECK_BYTES} bytes taken in ${sent.ms} ms`);
				throw new CableError("stalled", `the cable took ${sent.bytes} of ${SEND_CHECK_BYTES} bytes and then nothing more`);
			}
		}
		await openFresh({ baudRate, bufferSize: 65536 });
		const s = new SerialStream(port);
		s.baud = baudRate;
		s.pumping = s.pump();
		return s;
	}

	async pump() {
		let glitches = 0;
		while (!this.closed && this.port.readable) {
			this.reader = this.port.readable.getReader();
			try {
				for (;;) {
					const { value, done } = await this.reader.read();
					if (done) break;
					if (value.length) glitches = 0;
					this.buf = concat(this.buf, value);
					this.received += value.length;
					this.wake();
					if (this.first.length < 16) this.first = concat(this.first, value.subarray(0, 16 - this.first.length));
				}
			} catch (e) {
				// A framing, parity or overrun error or a break (a radio switched on or off with the cable in) ends only
				// this reader: the port gives a fresh readable and reading goes on. Stopping here left every later
				// reply unread ("nothing received"). A lost device has no readable, which ends the loop.
				const soft = SOFT_READ_ERRORS.has(e?.name);
				if (soft) glitches++;
				if (soft) this.lineErrors++;
				if (!this.closed && (!soft || glitches <= GLITCH_BURST || glitches % GLITCH_NOTE === 0))
					note(soft ? `serial read error${glitches > 1 ? ` (${glitches} in a row)` : ""}, reading on` : "serial read stopped", String(e?.message || e));
				if (!soft) break;
			} finally {
				this.reader.releaseLock();
			}
			if (glitches > GLITCH_BURST) await sleep(GLITCH_PAUSE);
		}
		// the device went away (or its port stopped reading): a page that kept this stream would talk to nothing
		if (!this.closed) this.lost = true;
	}

	// A port whose device went away has no writable: that is a lost connection (errorKey), not a TypeError. A write
	// the adapter never takes (its driver hung, its USB endpoint stalled) ends as a cable fault after limits.write
	// and its time on the line, instead of holding the page for good; what is still queued is dropped, and the
	// stream takes no more writes: the cable is opened afresh
	// While a stub passes the cable through (pace), in PACE_CHUNK pieces no faster than pace: some cable drivers keep
	// 115200 when asked for the radio UARTs' 112500, and a long frame 2.3 % fast overflows their FIFOs
	async write(data) {
		if (!this.pace || data.length <= PACE_CHUNK) return this.writeNow(data);
		let due = Date.now();
		for (let i = 0; i < data.length; i += PACE_CHUNK) {
			if (due > Date.now()) await sleep(due - Date.now());
			const part = data.subarray(i, i + PACE_CHUNK);
			await this.writeNow(part);
			due = Math.max(due, Date.now()) + (part.length * 10 * 1000) / this.pace;	// never a catch-up burst
		}
	}

	async writeNow(data) {
		if (this.fault) throw this.fault;
		if (!this.port.writable) throw new DOMException("The device has been lost.", "NetworkError");
		const w = this.port.writable.getWriter();
		this.outUntil = Math.max(Date.now(), this.outUntil) + lineMs(data.length, this.baud);
		try {
			const ms = limits.write + lineMs(data.length, this.baud);
			if ((await within(w.write(data), ms)) === LATE) {
				this.fault = new CableError("stalled", `the cable took no data for ${Math.round(ms / 1000)} s`);
				note("serial write stalled", `${data.length} bytes, ${ms} ms`);
				Promise.resolve(w.abort?.()).catch(() => {});
				throw this.fault;
			}
		} finally {
			try { w.releaseLock(); } catch (e) { /* a writer the abort already let go */ }
		}
	}

	clear() { this.buf = new Uint8Array(0); }

	// Resolves when bytes arrive or after ms, whichever is first: a protocol that waits for a one-byte answer per
	// frame (anytone.js) waits for the data, not for a timer's 4 ms clamp
	arrived(ms) {
		return new Promise((ok) => {
			const done = () => { clearTimeout(timer); this.waiters = (this.waiters || []).filter((w) => w !== done); ok(); };
			const timer = setTimeout(done, ms);
			(this.waiters ||= []).push(done);
		});
	}

	wake() {
		for (const w of this.waiters || []) w();
	}

	take(n) {
		const out = this.buf.slice(0, n);
		this.buf = this.buf.slice(n);
		return out;
	}

	// The port closes only once the pump has let go of its reader: WebSerial refuses to close a port whose stream is
	// still locked, and a port left open fails the next connection with "The port is already open"
	// What was written leaves first (OUT_SETTLE): a port closed with data going out can stop a cable for good. Not after
	// a stalled write: nothing leaves then
	async close() {
		this.closed = true;
		const wait = Math.min(this.outUntil + OUT_SETTLE - Date.now(), OUT_WAIT_MAX);
		if (!this.fault && wait > 0) await sleep(wait);
		try { await this.reader?.cancel(); } catch (e) { /* gone */ }
		// a pump that never ends (a browser that doesn't settle the read) must not hang the page's close
		await Promise.race([this.pumping, sleep(2000)]);
		try { await this.port.close(); } catch (e) { note("serial port did not close", String(e?.message || e)); }
	}

	// Another line rate on the same port (a stub's pass-through, stub.js passTo): Web Serial sets the rate only when a
	// port opens, so what was written leaves first, the pump lets go, and the port opens again at the new rate with
	// what was already read kept
	async setBaud(baudRate) {
		const wait = Math.min(this.outUntil + OUT_SETTLE - Date.now(), OUT_WAIT_MAX);
		if (wait > 0) await sleep(wait);
		this.closed = true;
		try { await this.reader?.cancel(); } catch (e) { /* gone */ }
		await Promise.race([this.pumping, sleep(2000)]);
		try {
			await this.port.close();
			await this.port.open({ baudRate, bufferSize: 65536 });
		} catch (e) {
			// no pump and no port: every later step fails with this at once, as a cable fault, not a silent radio
			this.lost = true;
			this.fault = new CableError("dropped", `the port did not open again at ${baudRate} baud (${e?.message || e})`);
			throw this.fault;
		}
		this.closed = false;
		this.baud = baudRate;
		this.pumping = this.pump();
	}
}

// The send check on a port just opened with a SEND_CHECK_CHUNK buffer: {ok, bytes taken, ms}. Never closes or drains
// the writer: Chromium drains on the browser's main thread, and on an adapter that sends nothing that froze the whole
// browser. A write left pending is aborted instead, which drops it at once.
async function sendsData(port, baudRate = 115200) {
	const w = port.writable.getWriter();
	const chunk = new Uint8Array(SEND_CHECK_CHUNK).fill(0xFF);
	const t0 = Date.now();
	const until = t0 + lineMs(SEND_CHECK_BYTES, baudRate) + limits.sendCheck;
	let bytes = 0;
	try {
		while (bytes < SEND_CHECK_BYTES) {
			if ((await within(w.write(chunk), Math.max(1, until - Date.now()))) === LATE) break;
			bytes += chunk.length;
		}
	} finally {
		if (bytes < SEND_CHECK_BYTES) await within(Promise.resolve(w.abort?.()), 1000);
		try { w.releaseLock(); } catch (e) { /* a writer the abort already let go */ }
	}
	const ms = Date.now() - t0;
	// a cable that sends gets the burst out before its port is closed (OUT_SETTLE): the queues still hold up to a few KB
	if (bytes >= SEND_CHECK_BYTES) await sleep(Math.max(0, lineMs(SEND_CHECK_BYTES, baudRate) - ms) + OUT_SETTLE);
	return { ok: bytes >= SEND_CHECK_BYTES, bytes, ms };
}

// Between the tries of a codeplug read, in ms: about 13 s of silence in all before it gives up
const CPS_RETRY_WAIT = [300, 1000, 2000, 3000];

class Link {
	constructor(stream, { timeout = 1500 } = {}) {
		this.s = stream;
		this.timeout = timeout;
		this.seq = 0x40;
	}

	async waitFor(test, timeout = this.timeout) {
		const until = Date.now() + timeout;
		for (;;) {
			const r = test(this.s.buf);
			if (r !== undefined) return r;
			if (Date.now() > until) return undefined;
			await sleep(2);
		}
	}

	// ---- debug link

	async request(cmd, payload = new Uint8Array(0)) {
		this.seq = (this.seq + 1) & 0xFF;
		const seq = this.seq;
		this.s.clear();
		await this.s.write(frame(cmd, seq, payload));
		const reply = await this.waitFor((buf) => parseFrames(buf).find((f) => f.seq === seq && (f.cmd === (cmd | 0x80) || f.cmd === 0xFF)));
		if (!reply) {
			wire(`cmd 0x${cmd.toString(16)} seq ${seq} len ${payload.length}: no answer`);
			throw new LinkError(`no answer to command 0x${cmd.toString(16)}`);
		}
		this.s.take(reply.end);
		wire(`cmd 0x${cmd.toString(16)} seq ${seq} len ${payload.length}: status ${reply.payload[0]} len ${reply.payload.length}`);
		if (!reply.payload.length || reply.payload[0] !== 0) {
			const satelliteOperation = cmd === CMD.SATELLITE && payload.length ? payload[0] : undefined;
			const operation = satelliteOperation === undefined ? "" :
				` operation 0x${satelliteOperation.toString(16).padStart(2, "0")}` +
				(satelliteOperation === 12 && payload.length >= 6 ?
					` profiles ${payload[4] + 1}-${payload[4] + payload[5]} of ${payload[3]}` : "");
			throw Object.assign(new LinkError(`command 0x${cmd.toString(16)}${operation}: status ${reply.payload[0]}`),
				{ status: reply.payload[0], operation: cmd === CMD.SATELLITE ? payload[0] : undefined });
		}
		return reply.payload.subarray(1);
	}

	async version() {
		return parseKv(new TextDecoder().decode(await this.request(CMD.VERSION)));
	}

	// HWOPT LIST (debuglink.md 3.25): [{name, value (-1: none stored), restart, choices, state}]; state ok, ask,
	// restart or hidden (a firmware without the key: ask while nothing is stored, else ok)
	async hwopts() {
		const kv = parseKv(new TextDecoder().decode(await this.request(CMD.HWOPT, new Uint8Array([0]))));
		return Array.from({ length: Number(kv["hwopt.count"] || 0) }, (_, i) => {
			const value = Number(kv[`hwopt.${i}.value`] ?? -1);
			return { name: kv[`hwopt.${i}.name`] || "", value, restart: kv[`hwopt.${i}.restart`] === "1",
				choices: (kv[`hwopt.${i}.choices`] || "").split("|"), state: kv[`hwopt.${i}.state`] || (value < 0 ? "ask" : "ok") };
		});
	}

	// HWOPT SET: store a choice (LinkError status 7 when the radio refuses: transmitting, or the board can't store it)
	async hwoptSet(option, choice) {
		await this.request(CMD.HWOPT, new Uint8Array([1, option, choice]));
	}

	// SUPPORT INFO (debuglink.md 3.29): {source, repo, hw.<part>, image.addr, image.size}; null from firmware without
	// the command (status 1 unknown, 4 not built in)
	async support() {
		try {
			return parseKv(new TextDecoder().decode(await this.request(CMD.SUPPORT, new Uint8Array([0]))));
		} catch (e) {
			if (e instanceof LinkError && (e.status === 1 || e.status === 4)) return null;
			throw e;
		}
	}

	// SUPPORT HASH: the firmware image's SHA-256 (hex), at most 32 KB a request so the radio carries on between them;
	// progress(done, size) after each step. null when the radio has no image span or no SUPPORT command
	async imageHash(progress = () => {}) {
		for (let i = 0; i < 4096; i++) {
			let kv;
			try {
				kv = parseKv(new TextDecoder().decode(await this.request(CMD.SUPPORT, new Uint8Array([1]))));
			} catch (e) {
				if (e instanceof LinkError && (e.status === 1 || e.status === 4)) return null;
				throw e;
			}
			if (kv["image.state"] === "done") return kv["image.sha256"] || null;
			if (kv["image.state"] !== "pending") return null;
			progress(Number(kv["image.done"] || 0), Number(kv["image.size"] || 0));
		}
		throw new LinkError("image hash: no end");
	}

	// INFO_CHIP (debuglink.md 3.9), offsets after the status byte
	async chip() {
		const r = await this.request(CMD.INFO_CHIP);
		if (r.length < 28) return null;
		// family: 0 STM32F4, 1 HR_C7000 (no option bytes: rdp to user read 0xFF); firmware before the byte was STM32F4 only
		return { idcode: u32le(r, 0), flashKb: u16le(r, 4), uid: toHex(r.subarray(6, 18)), token: u32le(r, 6), optcr: u32le(r, 18),
			rdp: r[22], wrp: u16le(r, 24), bor: r[26], user: r[27], family: r.length > 28 ? r[28] : 0 };
	}

	// STORAGE INFO (debuglink.md 3.13): whether the settings and journal region is ours, or still holds another
	// firmware's data ("foreign": the radio then refuses every settings save and codeplug write). "none": the region
	// didn't start (unusable flash). "nomap": the radio has no such region (a memory chip too small for the board's flash
	// map: nothing is stored, no codeplug is there and every write is refused). rangeForeign: the ID database's range
	// holds data RadioFoundry didn't write, so the radio offers less room for the database until a claim (false from a
	// build that doesn't send the flags byte). null from a build without the command
	async storageInfo() {
		let r;
		try {
			r = await this.request(CMD.STORAGE, new Uint8Array([0]));
		} catch (e) {
			if (e instanceof LinkError && e.status === DL_UNAVAILABLE) return { region: "nomap", pending: false, rangeForeign: false, settings: null, journal: null, calibration: null };
			if (e instanceof LinkError && !/no answer/.test(e.message)) return null;
			throw e;
		}
		if (r.length < 2) return null;
		const region = ["none", "ours", "foreign"][r[0]] || String(r[0]);
		const range = (o) => (r.length >= o + 8 ? { addr: u32le(r, o), size: u32le(r, o + 4) } : null);
		return { region, pending: !!r[1], rangeForeign: r.length > 26 && !!(r[26] & 1), settings: range(2), journal: range(10), calibration: range(18) };
	}

	// STORAGE CLAIM: the radio erases a foreign region and takes it (some 10 sector erases), or, with the region ours,
	// the foreign blocks of its ID database range; then the poll sees it ours. The token is the chip UID's low word, so
	// only a client that read INFO_CHIP can ask. True once it is ours; false when the claim ended without that
	async storageClaim({ timeout = 20000 } = {}) {
		const chip = await this.chip();
		if (!chip) throw new LinkError("no chip info");
		const before = await this.storageInfo();
		const range = before?.region === "ours";
		await this.request(CMD.STORAGE, concat(new Uint8Array([2]), le32(chip.token)));
		note(range ? "storage range claim sent" : "storage claim sent");
		const until = Date.now() + timeout;
		while (Date.now() < until) {
			await sleep(500);
			const i = await this.storageInfo().catch(() => null);
			if (!range && i?.region === "ours") return true;
			if (range && i && !i.pending) return !i.rangeForeign;
		}
		return false;
	}

	// READ_MEM (debuglink.md 3.10) in 1000-byte pieces: internal flash, the stock bootloader included
	async readMem(addr, size) {
		const out = new Uint8Array(size);
		for (let done = 0; done < size;) {
			const n = Math.min(1000, size - done);
			const r = await this.request(CMD.READ_MEM, concat(le32(addr + done), new Uint8Array([n & 0xFF, n >> 8])));
			if (r.length !== 4 + n || u32le(r, 0) !== addr + done) throw new LinkError(`READ_MEM answer does not match 0x${(addr + done).toString(16)}`);
			out.set(r.subarray(4), done);
			done += n;
		}
		return out;
	}

	// ---- open-firmware CPS

	// R area addr len: the reply is "R" + length (BE) + data, or "-" when refused. A read changes nothing, so one
	// that went unanswered or came back short is asked again, after the rest of a broken reply has drained. The waits
	// grow: a radio busy for a few seconds (a memory chip erase) must not end a minute-long backup halfway
	async cpsRead(area, addr, len, tries = 5) {
		for (let i = 0; i < tries; i++) {
			if (i) await sleep(CPS_RETRY_WAIT[Math.min(i, CPS_RETRY_WAIT.length) - 1]);
			this.s.clear();
			await this.s.write(concat(new Uint8Array([0x52, area]), be32(addr), new Uint8Array([len >> 8, len & 0xFF])));
			const got = await this.waitFor((buf) => {
				if (buf.length && buf[0] === 0x2D) return null;
				if (buf.length >= 3 && buf[0] === 0x52 && buf.length >= 3 + u16be(buf, 1)) return buf.slice(3, 3 + u16be(buf, 1));
				return undefined;
			});
			this.s.clear();
			wire(`R ${area} 0x${addr.toString(16)} ${len}: ${got === undefined ? "no answer" : got === null ? "refused" : `${got.length} bytes`}`);
			if (got !== undefined) {
				// a radio that went quiet and came back: the trail keeps it, for the report of a later failure
				if (i) note("codeplug read answered after retries", { addr: `0x${addr.toString(16)}`, tries: i + 1 });
				return got;	// null: refused (out of range, not offered)
			}
		}
		throw new LinkError(`no answer to a codeplug read at 0x${addr.toString(16)}`);
	}

	// The memory chip's size in bytes from the CPS radio info (flashBytes), null when the radio doesn't say
	async flashSize() {
		try {
			return flashBytes(parseRadioInfo(await this.cpsRead(9, 0, RADIO_INFO_LEN, 1))?.flashId);
		} catch {
			return null;
		}
	}

	// Read [addr, addr + size) of an area in pieces; stops early (and says so) when the radio refuses. RadioFoundry answers up
	// to 32 KB per read, older builds 2045 bytes (open-firmware-cps.md 2.1): each read takes what comes back.
	async cpsDump(area, addr, size, { chunk = 32768, progress = () => {}, signal } = {}) {
		const out = new Uint8Array(size);
		let done = 0;
		while (done < size) {
			if (signal?.aborted) throw new LinkError("stopped");
			const n = Math.min(chunk, size - done);
			const part = await this.cpsRead(area, addr + done, n);
			if (part === null || part.length === 0) return { data: out.subarray(0, done), complete: false };
			out.set(part.subarray(0, n), done);
			done += Math.min(part.length, n);
			progress(done, size);
		}
		return { data: out, complete: true };
	}

	// X 1 (prepare sector), X 2 (merge data), X 3 (commit): one 4 KB sector of the SPI flash
	async cpsWriteSector(addr, data) {
		return this.cpsWriteParts(addr, [[addr, data]]);
	}

	// One sector, changing only the given [addr, bytes] parts (each inside the sector at addr): the radio keeps the
	// sector's other bytes, so a part of a sector the codeplug shares with other data can be written safely. False
	// when a step fails; writeFailure then says which and how ("refused": '-', "no answer")
	async cpsWriteParts(addr, parts) {
		const sector = addr >>> 12;
		const ok = async (req, what) => {
			this.s.clear();
			await this.s.write(req);
			const r = await this.waitFor((buf) => (buf.length >= 1 && buf[0] === 0x2D ? false : buf.length >= 2 ? true : undefined), Math.max(3000, this.timeout));
			this.s.clear();
			const result = r === true ? "ok" : r === false ? "refused" : "no answer";
			wire(`${what}: ${result}`);
			if (r !== true) this.writeFailure = { what, result };
			return r === true;
		};
		this.writeFailure = null;
		if (!await ok(new Uint8Array([0x58, 1, sector >> 16, (sector >> 8) & 0xFF, sector & 0xFF]), `X 1 sector 0x${addr.toString(16)}`)) return false;
		for (const [a, data] of parts) {
			for (let o = 0; o < data.length; o += 1024) {
				const part = data.subarray(o, o + 1024);
				if (!await ok(concat(new Uint8Array([0x58, 2]), be32(a + o), new Uint8Array([part.length >> 8, part.length & 0xFF]), part), `X 2 0x${(a + o).toString(16)} ${part.length}`)) return false;
			}
		}
		return ok(new Uint8Array([0x58, 3]), "X 3 commit");
	}

	async cpsClose() {
		this.s.clear();
		await this.s.write(new Uint8Array([0x43, 5]));
		await this.waitFor((buf) => (buf.length ? true : undefined), 500);
		this.s.clear();
	}
}

// Ask a running RadioFoundry radio what it is. Returns null when nothing answers.
async function probe(link) {
	try {
		const v = await link.version();
		let chip = null;
		try { chip = await link.chip(); } catch (e) { /* older firmware */ }
		return { board: v.board, git: v.git, codec: v.codec, features: v.features || "", display: v.display, version: v, chip };
	} catch (e) {
		link.probeError = e;
		return null;
	}
}

// Ports this site was granted before and that are plugged in now (the browser's chooser marks them paired), as a
// chooser with these filters would list them
async function grantedPorts(filters) {
	if (!serialSupported()) return [];
	return (await serialApi().getPorts()).filter((p) => {
		const i = p.getInfo();
		return filters.some((f) => i.usbVendorId === f.usbVendorId && (f.usbProductId === undefined || i.usbProductId === f.usbProductId));
	});
}

// The granted ports that can be the one at `last` ({port, info}) after its device went away: that port itself first, then
// the others with its USB IDs (a second cable of the same kind looks the same, so the caller checks what answers)
async function returnedPorts(filters, { port = null, info = {} }) {
	const same = (await grantedPorts(filters)).filter((p) => {
		const i = p.getInfo();
		return i.usbVendorId === info.usbVendorId && i.usbProductId === info.usbProductId;
	});
	return same.sort((a, b) => (b === port) - (a === port));
}

// A granted port (grantedPorts) whose radio answers, so the page needs no chooser: want(probe) says whether it's the
// radio expected. {stream, port, probe}, or null (none answered, the page shows the chooser). The probe is short: the
// chooser opens only within a few seconds of the click that asked for it
// A cable that fails its send check (SerialStream.open) is the answer when no other port is: its CableError is thrown,
// so the page says what to do instead of opening it once more
async function knownRadioPort(filters, want = () => true) {
	let stuck = null;
	for (const port of await grantedPorts(filters)) {
		let stream;
		try {
			stream = await SerialStream.open(port);
		} catch (e) {
			if (e instanceof CableError) stuck = e;
			continue;	// held by another tab or program, or a cable that sends nothing
		}
		const p = await probe(new Link(stream, { timeout: 700 }));
		if (p && want(p)) return { stream, port, probe: p };
		try { await stream.close(); } catch { /* gone */ }
	}
	if (stuck) throw stuck;
	return null;
}

// Why a probe got no answer, for the message and the error report: what failed, and what the port gave meanwhile.
// kind "silent": nothing at all (the wrong port, a radio that is off, a cable not plugged in fully); "link": debug
// link frames that weren't the reply (RadioFoundry, but the exchange failed); "other": bytes that aren't the debug
// link, so something else answers there, most often a radio still on its original firmware
function silence(link) {
	const s = link.s || {};
	const first = s.first || new Uint8Array(0);
	const kind = !s.received ? "silent" : first[0] === SOF1 && first[1] === SOF2 ? "link" : "other";
	return { kind, cause: link.probeError ? String(link.probeError.message || link.probeError) : null,
		received: s.received ?? null, first: first.length ? toHex(first) : null };
}

// The open-firmware CPS's radio info (open-firmware-cps.md 4: area 9, little endian): {structVersion, radioType, git,
// built, flashId, features}, or null when the bytes aren't that structure. Checked field by field, so a reply of another
// protocol that happens to start with "R" isn't taken for it. The revision or the build date must be there: our shim
// (core/cps/cps_openfw.c) always fills the revision ("unknown" without git) and leaves the date empty when built
// without git, so all zeros after the struct version is not that structure
const RADIO_INFO_LEN = 46;
// The memory chip's size from the radio info's flash part id, whose low byte is the JEDEC capacity code (log2 of the
// size: 0x4018 is 16 MB); null when the radio gives none
function flashBytes(flashId) {
	const code = (flashId ?? 0) & 0xFF;
	return code >= 0x10 && code <= 0x1C ? 2 ** code : null;
}

function parseRadioInfo(b) {
	if (!b || b.length < 40) return null;
	// ASCII, NUL padded: printable characters, then only NULs
	const text = (o, n) => {
		const f = b.subarray(o, o + n);
		const end = f.indexOf(0) < 0 ? n : f.indexOf(0);
		if (f.subarray(0, end).some((c) => c < 0x20 || c > 0x7E) || f.subarray(end).some((c) => c !== 0)) return null;
		return String.fromCharCode(...f.subarray(0, end));
	};
	const structVersion = u32le(b, 0), radioType = u32le(b, 4), git = text(8, 16), built = text(24, 16);
	if (structVersion < 1 || structVersion > 15 || radioType > 63 || git === null || built === null) return null;
	if (!git && !built) return null;
	if (built && !/^\d{8,14}$/.test(built)) return null;
	return { structVersion, radioType, git, built, flashId: b.length >= 44 ? u32le(b, 40) : null,
		features: b.length >= 46 ? u16le(b, 44) : null };
}

// A radio whose port refused the debug link probe with the open-firmware CPS's "-" (open-firmware-cps.md 2: the reply to
// any request it doesn't know) is asked for its radio info, a read that changes nothing on the radio; never a C control
// command (some save settings or restart the radio). The info, or null when the port isn't that protocol. A
// RadioFoundry build with the CPS shim but without the debug link (CONFIG_DEBUGLINK=n) answers the same way
async function openFirmwareInfo(link) {
	const first = link.s?.first;
	if (silence(link).kind !== "other" || first?.[0] !== 0x2D) return null;
	try {
		return parseRadioInfo(await link.cpsRead(9, 0, RADIO_INFO_LEN, 1));
	} catch (e) {
		return null;
	}
}

// Whether a radio that answers like another open firmware runs the RadioFoundry build just written (manifest: its
// manifest), so without the debug link: the build's feature list leaves DEBUGLINK out. A build with DEBUGLINK answers
// over the debug link, so a radio that doesn't runs something else. Only when the features aren't known (a local image:
// "") does the revision decide: the radio info carries the version the Makefile stamps (8 hex digits and maybe
// "-dirty"), and that build's commit is the one just written. A build of unknown features and another commit can't be
// told from another open firmware
function writtenWithoutLink(info, manifest) {
	if (!info || !manifest) return false;
	const feats = String(manifest.features || "").split(",").filter(Boolean);
	if (feats.length) return !feats.includes("DEBUGLINK");
	const head = String(info.git || "").split("-")[0].toLowerCase();
	return /^[0-9a-f]{7,}$/.test(head) && String(manifest.git || "").toLowerCase().startsWith(head);
}

// silence(), told apart further where the port can be asked: kind "openfw" for a radio on another open firmware (one that
// answers the open-firmware CPS protocol), with its radio type and revision. A RadioFoundry build without the debug link
// answers the same way; written: the manifest of the build just written, so that it is told apart (kind
// "rfoundry-nodebug") right after installing it
async function whyNoAnswer(link, { written = null } = {}) {
	const why = silence(link);
	const info = await openFirmwareInfo(link);
	if (!info) return why;
	return { ...why, kind: writtenWithoutLink(info, written) ? "rfoundry-nodebug" : "openfw", radioType: info.radioType, git: info.git };
}

// The message for whyNoAnswer()'s kind (site/i18n/en.json)
function noAnswerKey(why) {
	return { openfw: "flash.err.openfw", "rfoundry-nodebug": "flash.err.rfoundry_nodebug", other: "flash.err.not_rfoundry" }[why?.kind]
		|| "flash.err.no_answer";
}

return {CableError,Link,LinkError,crc16,SerialStream,serialApi};
})();
rfModules.stub=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// The C7 stub over WebSerial: flash access for the HR_C7000 radios (DM-32UV, DM-1801 Pro, DB25-D) through the RAM
// monitor stub/stubtool.py loads, ported from that tool (its protocol, its retries, its checks). One image, the universal
// stub, serves every radio: it copies itself to its run address wherever it was loaded, and the page sends it the
// board's profile (CONFIG) after HELLO and checks the echo before any write. Two ways to get the stub running:
//
//   boot ROM   radio off, cable in, then switched on: the SoC's serial boot ROM greets the host and takes the stub
//   from RadioFoundry   a running RadioFoundry built with CONFIG_STUB_ENTRY=y takes it over its debug link (docs/spec/debuglink.md 3.18)
//
// Then the stub reads both flash chips (every 4 KB sector checked against the radio's own CRC-32) and writes the
// program flash's application area, 0xC000 up; the bootloader below it is never written, and the boot ROM is in the
// chip, so a radio can always be loaded again whatever is in its flash.

const { be32, concat, crc32, le32, sleep, u32le }=rfModules["bytes"];
const { decodeBlock }=rfModules["lz4"];
const { CableError, Link, LinkError, crc16 }=rfModules["link"];
const protect=rfModules["protect"];

// USB-serial chips known to take the boot ROM load well (adapter.js names a cable by these)
const GOOD_CHIPS = ["FTDI", "CP210x", "PL2303"];

// code: what kind of failure, for the page's next offer ("rom-late": the boot ROM stopped waiting for the answer to its
// greeting; "rom-booted": the radio started its firmware and no greeting was seen)
class StubError extends Error {
	constructor(message, code = null) {
		super(message);
		this.code = code;
	}
}
// A damaged, short or missing frame, or a sector that failed its CRC: worth asking again
class FrameError extends StubError {}
// The NAND's ECC failed on the sector being read (status ECC): not worth asking again
class EccError extends StubError {}
// An install stopped after its first write and its tries ran out: the radio has no complete firmware, and the loader
// still runs, so Try Again (the same write against the same loader) finishes it
class UncommittedError extends StubError {
	constructor(message, cause) {
		super(message, "uncommitted");
		this.cause = cause;
	}
}

// The link check (stubtool.py check_link; a failure on a radio whose firmware is complete is CableError "unreliable",
// with nothing erased or written): full-size frames to the radio and CRC-checked reads back, LINK_CHECK_ROUNDS rounds or
// until LINK_CHECK_BYTES moved, whichever is more, but never past LINK_CHECK_MS once its first round is done;
// LINK_CHECK_LOST lost replies pass
const LINK_CHECK_BYTES = 256 * 1024, LINK_CHECK_MS = 5000, LINK_CHECK_ROUNDS = 2, LINK_CHECK_LOST = 1;
const INSTALL_TRIES = 3;	// runs of the one write path in an install, the first included (stubtool.py INSTALL_TRIES)
// checkLink reads the program flash's bootloader area, below every board's application start (stubtool.py LINK_READ_AT)
const LINK_READ_AT = 0x1000, LINK_READ_END = 0xC000;

// A request turned down for what it is (wrong image, wrong radio, a protected or codec sector), before anything is
// written: the same again gives the same answer, so keepWriting passes it on as it is (stubtool.py Refusal)
const refusal = (message, extra = {}) => Object.assign(new StubError(message), { refusal: true }, extra);
// A failure of the link itself (a port gone, a damaged or missing frame, no reply), which a reconnect can mend; every
// other error (the radio's or the tool's own answer, a bug such as a TypeError) is not (stubtool.py is_transport).
// LINK_ERRORS: the names Web Serial and WebUSB give a lost or broken connection, and link.js's cable fault
const LINK_ERRORS = new Set(["NetworkError", "NotFoundError", "BreakError", "FramingError", "ParityError", "BufferOverrunError", "CableError"]);
const isTransport = (e) => e instanceof FrameError || e?.transport === true || (!(e instanceof StubError) && LINK_ERRORS.has(e?.name));

const notFinished = (cause, tried, lost = false) => new UncommittedError(`the install did not finish (${cause.message}${lost ? "; then the loader did not answer again" : ""}), and ${tried} ${tried === 1 ? "try" : "tries"} did not get it done`, cause);

// Run an install through its one write path (write(): only the sectors that differ are written, each checked) and,
// when the link drops after a run of this install erased or wrote (stub.runWrote), get the link back and run it again: the loader
// still runs from RAM and holds the radio's power, and the next run writes only what still differs. Each run and each
// reconnect that fails uses one of `tries`. A refusal, a stop by the user or any failure while the firmware is complete
// (stub.mayBeIncomplete() false) passes on as it is. Any other failure on a radio that may have no complete firmware ends at
// once in an UncommittedError carrying what stopped the install (never a reconnect's advice: the page says what to do)
async function keepWriting(stub, write, { tries = INSTALL_TRIES, log = () => {} } = {}) {
	let tried = 0;
	stub.runWrote = false;	// any run since the first erase: a rerun's read-only phase may fail and be tried again
	for (;;) {
		tried++;
		let last;
		try {
			return await write();
		} catch (e) {
			if (e.refusal || !stub.mayBeIncomplete() || e.message === "stopped") throw e;
			if (!(stub.runWrote && isTransport(e))) throw e instanceof UncommittedError ? e : notFinished(e, tried);
			last = e;
		}
		let back = false, lost = false;
		while (tried < tries) {
			log(`the install stopped (${last.message}); the loader still runs, so the install carries on (try ${tried + 1} of ${tries})`);
			try {
				await stub.reconnect();
				back = true;
				break;
			} catch (e2) {
				tried++;
				lost = true;
			}
		}
		if (!back) throw notFinished(last, tried, lost);
	}
}

// how long a stopped install waits for the loader to answer again, as stubtool.py RECONNECT_S
const RECONNECT_MS = 20000;
const SECTOR = 4096, PAGE = 256, WINDOW = 16, PACK = 16, CHUNK = 1024, ROM_BLOCK = 256;
const OK = 0x05, BADSUM = 0x0A, BADOP = 0x0B, SPITIMEOUT = 0x0C, TOOLONG = 0x0E, NOWEL = 0x0F;
// A sector read or checksum of the SPI NAND (NAND_FLAG): a page of it has more bit errors than the chip's ECC corrects
// (its status feature reads ECC 2). It reads the same every time, so it is never asked for again: Stub.nandRaw takes
// the page as the chip holds it instead
const ECC = 0x0D;
const NAND_PAGE = 2048;
const WRITE_VERSION = 7;	// the stub has op 0x0E (WRITE): a sector erased, programmed and read back in one request
const SSI_PROG = 0x04000000, SSI_DATA = 0x140A0000;
const QUAD_ENABLE = 0x1100005C, LCSFC_BAUDR = 0x11000030, SYS_SOFT_RSTN = 0x11000000, TIMER2_VALUE = 0x14000018;
const WDT_LOCK = 0x14010000, WDT_EN = 0x14010010, WDT_KEY = 0x5ADA7200;
// RadioFoundry's restart-cause mark (docs/spec/crash-log.md 1.3; stubtool.py CRASH_SOFT_MARK): the reset was asked for
const CRASH_SOFT_MARK = 0x18007EF4, CRASH_BOOT_SOFT = 0x54464F53;
const STUB_MAGIC = 0x42533743, DL_STUB = 0x1A;
// DL_CMD_RX2: the second SoC of a radio with two (the GD-88), reached through the first (docs/spec/debuglink.md 3.22)
const DL_RX2 = 0x1E, RX2_F = { present: 1, up: 2, bridge: 4, restart: 8, forward: 16 };
// The end of a pass-through: these 4 bytes alone, with quiet on the cable before and after (docs/spec/rx2-link.md 4.1;
// the spec asks for 2 ms or more)
const BRIDGE_EXIT = [0x7E, 0xE7, 0x81, 0x18], BRIDGE_QUIET_MS = 20;
// PASS (op 0x0F, stub protocol 8): the stub on the first SoC passes the cable through to its UART to the second, until
// the same exit sequence (stub/README.md). PASS_IDLE_MS 0: nothing else ends it, however long the page waits
const OP_PASS = 0x0F, PASS_IDLE_MS = 0, PASS_GUARD_MS = 10;
// The rate an HR_C7000 UART really runs at for a nominal one: its clock over 16 times the nearest whole divisor (no
// fractional divider). PASS forwards byte by byte through 16-byte FIFOs, so the cable must run at this rate: at 36 MHz
// 115200 is 112500, and a 4 KB frame sent 2.3 % fast overflows the first SoC's FIFO (docs/spec/rx2-link.md 4.2). A rate
// within PASS_RATE_SLACK of the cable's is left alone. null when the clock can't be right
const PASS_RATE_SLACK = 0.005;
// While passing, the cable is fed at most this share of the UARTs' rate (SerialStream.pace)
const PASS_PACE = 0.96;
function wholeRate(hz, nominal) {
	if (!(hz > 1e6 && hz < 4e8)) return null;
	return Math.floor(hz / (16 * Math.max(1, Math.round(hz / (16 * nominal)))));
}
// The rx2 link's STUB frame (docs/spec/rx2-link.md 2): the second SoC's RadioFoundry starts its first stage
const RX2_STUB = 0x05, RX2_STUB_MAGIC = 0x53545542;
function rx2Frame(type, seq, payload) {
	const body = concat(new Uint8Array([payload.length, type, seq]), payload);
	const c = crc16(body);
	return concat(new Uint8Array([0xA5, 0x5A]), body, new Uint8Array([c >> 8, c & 0xFF]));
}
const ROM_HELLO = [0x02, 0x24, 0x00, 0x03], ROM_ACK = [0x02, 0x05, 0x00, 0x03], ROM_REPLY = [0x02, 0x14, 0x00, 0x03];
// The boot ROM's two other frames: it stops waiting (about 48 ms after its greeting when no answer came) and starts the
// firmware; and its NAK (BADSUM), which is also how it answers a repeated greeting reply once it took the first one
const ROM_NAK = [0x02, 0x0A, 0x00, 0x03];
// The ack, also with bit 7 set in any byte: a sender 5 % fast against its receiver (the GD-88's second SoC under a first
// stage from before divisor 20, docs/spec/rx2-link.md 4.2) has its last data bit read in the stop bit. The NAK and the
// ROM's other frames differ in the low 7 bits
const romAcked = (b, at) => b.length >= at + 4 && ROM_ACK.every((x, k) => (b[at + k] & 0x7F) === x);
// What the ROM sends when it stops waiting is the address it starts, little endian: 00 10 00 03 (0x03001000) on a
// radio with a loader at the start of its flash, 00 c0 00 03 (0x0300C000) on one whose flash names the application (a
// board with rom_entry). So a sign-off is any address in the program flash (0x03......) on a 256-byte boundary past
// the first; the ROM's own frames all start with 02 and never match
const signOffAt = (b, i) => b[i] === 0x00 && b[i + 3] === 0x03 && (b[i + 1] | b[i + 2]) !== 0;
const romSignOffs = (b) => {
	let n = 0;
	for (let i = 0; i + 4 <= b.length; i++) n += signOffAt(b, i) ? 1 : 0;
	return n;
};
// The ROM said it stopped waiting. sent: the frame just written, which a cable that echoes sends back (the stub image
// holds such addresses, so the ones in an echo don't count)
const gaveUp = (b, sent = null) => romSignOffs(b) > (sent ? romSignOffs(sent) : 0);
// Before the greeting, switching the radio on puts stray bytes on the line: there a sign-off counts only as the last
// thing received, with the line quiet after it for this long (ms)
const SIGN_OFF_QUIET = 30;
// The boot ROM's greeting and sign-off seen through a cable that reads the line at another rate: a PL2303 adapter in a
// bad state keeps the rate it had before and ignores the page's (gotchas 16.6), so 02 24 00 03 comes in as 70 80 70 00 7c.
// Its shape still shows: two bursts of a few bytes, the second 25 to 300 ms after the first (the ROM's ~48 ms plus
// the USB's delays), then a quiet line, with no greeting in them. Bursts are bytes less than BURST_GAP ms apart; a
// group ends after GROUP_QUIET ms of quiet. Stray bytes from the power switch come one at a time
const BURST_GAP = 15, GROUP_QUIET = 300, GARBLED_MIN = 2, GARBLED_APART = [25, 300];
// Slow cable mode: the greeting reply goes out this often while the radio is switched on, and on for ROM_REPEAT_AFTER
// ms once the greeting is seen: the ROM drops what reaches it before its greeting, so only the answers sent after that
// count, and the ROM's 48 ms must be covered however late the greeting shows here (hardware-dm32.md 13.3)
const ROM_REPEAT = 30, ROM_REPEAT_AFTER = 150;
// How long a wait for a quiet line lasts at most, in ms (Stub.drain)
const limits = { drain: 8000 };
// memory: SSI base, the GPIO chip select (the data flash's is PTA18), size. A radio's data memory is either the SPI NOR
// flash (q128) or an SPI NAND on the same bus and chip select (nand): the universal stub reads the NAND's 2 KB pages
// without their spare bytes, two to a 4 KB sector, when a read or checksum request carries NAND_FLAG and the stub was
// configured for a NAND board (stub/stubtool.py). It is only ever read.
const MEM = {
	progmem: { base: SSI_PROG, cs: null, size: 0x100000, name: "program memory" },
	q128: { base: SSI_DATA, cs: 18, size: 0x1000000, name: "data memory" },
	nand: { base: SSI_DATA, cs: 18, size: 0x10000000, name: "NAND", nand: true },
};
const NAND_FLAG = 4;
// A write resolves when the bytes reach the computer's USB-serial driver, before the USB transfer: a margin for that
// queue. A cable's latency timer delays only what comes back from the radio, never a write
const NOREPLY_DRAIN_MS = 50;
// played when a run finishes: three green flashes, then the slow yellow blink resumes
const DONE_LED = [[0, 255, 150], [0, 0, 150], [0, 255, 150], [0, 0, 150], [0, 255, 150], [0, 0, 150]];

const sum8 = (b) => b.reduce((a, x) => (a + x) & 0xFF, 0);
const be16 = (n) => new Uint8Array([(n >> 8) & 0xFF, n & 0xFF]);
const u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const romCmd = (op, payload = new Uint8Array(0)) => concat(new Uint8Array([0x02, op, sum8(payload), 0x03]), payload);
const isBlank = (b) => b.every((x) => x === 0xFF);
const hexBytes = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
// the flags and chip select of a request; a sector read or checksum of the NAND also carries NAND_FLAG (a plain SPI
// transfer never does: the command bytes are the caller's)
const memArgs = (m, sectors = false) => new Uint8Array([1 | (m.cs !== null ? 2 : 0) | (sectors && m.nand ? NAND_FLAG : 0), m.cs || 0]);

function find(buf, pat) {
	outer: for (let i = 0; i + pat.length <= buf.length; i++) {
		for (let k = 0; k < pat.length; k++) if (buf[i + k] !== pat[k]) continue outer;
		return i;
	}
	return -1;
}

const SRAM = [0x10000, 0x58000];	// the HR_C7000's main SRAM (hardware-dm32.md 2)

// The universal stub from data/c7000-stub.json: the image, its power-on load address, and the RAM it runs in
function stubImages(json) {
	const image = Uint8Array.from(atob(json.univ.data), (c) => c.charCodeAt(0));
	return { image, sha: json.univ.sha256, load: json.univ.load, run: json.univ.run, end: json.univ.end };
}

// [run, end) from a universal stub's parameter block ('UCFG' at 0x80, layout 2 or later), or null
function univLayout(image) {
	if (image.length < 0xC0 || String.fromCharCode(...image.subarray(0x80, 0x84)) !== "UCFG") return null;
	if ((image[0x84] | (image[0x85] << 8)) < 2) return null;
	return [u32le(image, 0xB8), u32le(image, 0xBC)];
}

// The boot ROM's flag at program flash 0 on a radio it starts directly, followed by the entry address (little endian)
const ROM_FLAG = Uint8Array.of(0x74, 0x68, 0x64, 0x0C);	// "thd\x0c"
const hasRomFlag = (sector) => sector.length >= 8 && ROM_FLAG.every((b, i) => sector[i] === b);

// The flag sector that names entry (stubtool.py write_rom_flag): the flag, the entry, then the rest of the current
// sector when it holds the flag already, else 0xFF
function romFlagSector(cur, entry) {
	const out = hasRomFlag(cur) ? cur.slice(0, SECTOR) : new Uint8Array(SECTOR).fill(0xFF);
	out.set(ROM_FLAG, 0);
	out.set(le32(entry), 4);
	return out;
}

// The universal stub's own LED pins until CONFIG (PTB1 red, PTB0 green), and where its parameter block holds them
// (led_red, led_green: u32 little endian each)
const DEFAULT_LED = { red: 33, green: 32 }, UCFG_LED = 0xA8;
// its UART before CONFIG, power latch and key (u32 each)
const UCFG_UART = 0x8C, UCFG_LATCH = 0x9C, UCFG_KEY = 0xA0;

// The universal stub with the board's LED pins in its parameter block (stubtool.py univ_for_board): the stub drives its
// LED pins from its first instruction, before CONFIG, and on some radios its own pins do something else. A SoC of a
// radio with two (board, its stub_board: pair) also gets the UART it listens on, its power latch and key. A copy; the
// image as it is without led or a parameter block
function univForBoard(image, led, board = null) {
	if (!led || !univLayout(image)) return image;
	const out = image.slice();
	out.set(le32(led.red), UCFG_LED);
	out.set(le32(led.green), UCFG_LED + 4);
	if (board?.pair)
		for (const [off, v] of [[UCFG_UART, board.uart || 0], [UCFG_LATCH, board.latch], [UCFG_KEY, board.key]]) out.set(le32(v), off);
	return out;
}

// The checks stubtool's check_univ_load makes before the stub is sent: its run area inside SRAM, the image 4-byte
// aligned inside SRAM and inside the window the firmware offers, and no overlap between the loaded copy and the copy
// the entry code makes at the run address (the stub would stop at its entry instead)
function univFits(image, load, window = null) {
	const lay = univLayout(image);
	if (!lay) throw new StubError("this does not look like the universal stub image");
	const [run, end] = lay, n = image.length, hex = (x) => "0x" + x.toString(16);
	if (!(SRAM[0] <= run && run + n <= end && end <= SRAM[1])) throw new StubError(`the stub's RAM ${hex(run)}-${hex(end)} is outside SRAM`);
	if (load % 4 || load < SRAM[0] || load + n > SRAM[1]) throw new StubError(`the stub can't be loaded at ${hex(load)}`);
	if (window && (load < window[0] || load + n > window[0] + window[1])) throw new StubError(`the stub does not fit the RAM the firmware offers at ${hex(window[0])}`);
	if (load !== run && load < run + n && run < load + n) throw new StubError(`loading the stub at ${hex(load)} overlaps its run address ${hex(run)}`);
	return lay;
}

class Stub {
	// stream: link.js SerialStream or a simulated one (buf, write, clear, take)
	// reopen: opens the loader's port again after its device went away (reconnect), resolving the new stream
	constructor(stream, { log = () => {}, retries = 6, cable = "", reopen = null } = {}) {
		this.s = stream;
		this.reopen = reopen;
		this.reconnectMs = RECONNECT_MS;
		this.log = log;
		this.cable = cable;	// the programming cable's chip (adapter.js), named in a boot ROM error
		this.echo = false;	// the cable sends back what the page sends (seen in the boot ROM load)
		this.acksHigh = 0;	// boot ROM acks that came with bit 7 set (romAcked)
		this.retries = retries;
		this.retried = 0;
		this.info = null;
		this.size = {};		// per-radio memory sizes where they differ from MEM (the DB25-D's program flash is 2 MB)
		this.v6 = null;		// the universal stub's HELLO fields (protocol 6); null for an older stub
		this.sectorOp = false;	// protocol 7: whole-sector writes (op 0x0E); else one SPI request per step
		this.configured = null;	// the board profile the stub confirmed after CONFIG
		// the board's protected regions (c7000.boards[id].protect, board.toml [[flash.protect]]), from the profile
		// configure() gets: every erase and program checks them before it is sent
		this.protect = [];
		this.noise = null;	// {bytes, ms} once a wait for a quiet line gave up (drain)
		// the one "may be incomplete" fact (mayBeIncomplete): the radio read uncommitted at the start of this run
		// (committed), or an erase went out since. Never from a loader merely found running
		this.touched = false;
		this.runWrote = false;	// a run of this keepWriting erased or wrote (set before the first erase)
		this.linkChecked = false;	// checkLink passed in this session
		this.resetSent = false;	// restartFirmware passed its check and sent the reset
		// a board the boot ROM starts directly (board.toml [flash.stub] rom_entry, from configure's profile): committed()
		// also wants the flag sector at 0 to name this entry
		this.romEntry = null;
		this.flagPlan = null;	// {entry, sector}: the boot ROM flag sector an install planned, kept across its reruns
	}

	// ---- the link check before an install's first erase, and the way back to the loader after a stop

	// The payload of checkLink's frames to the radio: a WRITE's on a protocol 7 stub, else the longest the stub takes
	probeLen() {
		return this.sectorOp ? SECTOR + 10 : this.info?.maxPayload || CHUNK + 8;
	}

	// One op 09 request of `count` sectors of memory m from sa, streamed: yields each record {crc, method, data} (method 1
	// LZ4, 0 raw, 2 blank). A status the stub refuses with throws StubError, a NAND ECC failure EccError (with ecc), any
	// other fault FrameError; the rest of the stream must then be drained. readSectors and linkBlocks read through it
	// (stubtool.py sectors)
	async *sectors(m, sa, count, compress, ecc = null) {
		this.s.clear();
		const payload = concat(be32(m.base), memArgs(m, true), be32(sa), new Uint8Array([count, compress ? 1 : 0]));
		await this.s.write(concat(new Uint8Array([0x02, 0x09, 0, payload.length, sum8(payload), 0x03]), payload));
		for (let i = 0; i < count; i++) {
			const [status, r] = await this.readFrame(i === 0 ? 3000 : 1500);
			if (status !== OK) {
				if (status === BADOP || status === TOOLONG) throw new StubError(`stub op 0x09 refused: status 0x${status.toString(16)}`);
				if (status === ECC && ecc) throw new EccError(`0x${(sa + i * SECTOR).toString(16)}: the NAND's ECC fails`);
				throw new FrameError(`stub op 0x09: status 0x${status.toString(16)}`);
			}
			if (r.length < 7 || r.length !== 7 + ((r[5] << 8) | r[6])) throw new FrameError("sector record malformed");
			yield { crc: u32be(r, 0), method: r[4], data: r.subarray(7) };
		}
	}

	// checkLink's read: `count` sectors of the bootloader area from LINK_READ_AT up (never erased, so full sectors on a
	// rerun too, where the application's start sector reads blank) streamed (op 09, uncompressed), each checked against
	// the radio's CRC (FrameError if one doesn't match). Resolves the bytes they took on the cable.
	async linkBlocks(count) {
		let moved = 0;
		for await (const { crc, method, data } of this.sectors(MEM.progmem, LINK_READ_AT, Math.min(count, (LINK_READ_END - LINK_READ_AT) / SECTOR), false)) {
			if (!unpack(crc, method, data)) throw new FrameError("a sector does not match the radio's CRC");
			moved += data.length + 13;
		}
		return moved;
	}

	// Before an install's first erase: full-size frames to the radio (op 0E with a flag no stub takes, refused with BADOP
	// once its checksum checked out: nothing is written) and streamed reads back, each checked by CRC. A damaged frame,
	// a CRC that doesn't match or more than LINK_CHECK_LOST lost replies throw CableError "unreliable", with the radio as
	// it was.
	async checkLink() {
		const t0 = Date.now(), n = this.probeLen();
		let moved = 0, rounds = 0, lost = 0;
		const bad = async (why, damaged) => {
			this.retried++;
			if (damaged || lost >= LINK_CHECK_LOST) {
				// the rest of a streamed read (3 s at 115200 baud), or it hides the next replies; the fault found is reported
				try { await this.drain(300); } catch (e) { /* gone */ }
				const text = `the cable or USB link to the radio is unreliable (${why}, after ${moved >> 10} KB)`;
				if (this.mayBeIncomplete()) throw new StubError(text);	// keepWriting says what that means: never "nothing was erased"
				throw new CableError("unreliable", `${text}: nothing was erased or written`);
			}
			lost++;
			this.log(`link check: ${why}, once more`);
			await this.drain(300);
		};
		while (!rounds || ((rounds < LINK_CHECK_ROUNDS || moved < LINK_CHECK_BYTES) && Date.now() - t0 < LINK_CHECK_MS)) {
			rounds++;
			for (let i = 0; i < 4; i++) {
				const junk = new Uint8Array(n - 10);
				crypto.getRandomValues(junk);
				try {
					await this.request(0x0E, concat(new Uint8Array(4), new Uint8Array([0x80, 0]), new Uint8Array(4), junk), { retries: 0, timeout: 2000 });
					throw new StubError(`the loader took the link check's frame${this.mayBeIncomplete() ? "" : ": nothing was erased or written"}`);
				} catch (e) {
					if (e.status === BADOP) moved += n + 12;
					else if (e.status !== undefined || !(e instanceof StubError) || e.message.startsWith("the loader took")) throw e;
					else await bad(e.message.replace(/^.*\((.*)\)$/, "$1"), !e.message.includes("no or malformed reply header"));
				}
			}
			try {
				moved += await this.linkBlocks(8);
			} catch (e) {
				if (!(e instanceof FrameError)) throw e;
				await bad(e.message, !e.message.includes("no or malformed"));
			}
		}
		this.log(`link check: ${moved >> 10} KB both ways in ${((Date.now() - t0) / 1000).toFixed(1)} s, every frame intact`);
	}

	// After an install stopped mid-write: the loader still runs from RAM. Let it finish what it was doing, drop what came
	// late and get a HELLO back, for up to RECONNECT_MS with growing pauses (stubtool.py reconnect). A port that closed
	// (a USB serial adapter enumerated again), or that takes no more writes after a stalled one (link.js fault), is
	// opened again through `reopen`, which may give another cable of the same kind: one where this radio's loader doesn't
	// answer is closed, and the next try opens again
	async reconnect() {
		await sleep(300);
		const end = Date.now() + this.reconnectMs;
		let pause = 300;
		for (;;) {
			let opened = false;
			try {
				if ((this.s.lost || this.s.closed || this.s.fault) && this.reopen) {
					try { await this.s.close?.(); } catch (e) { /* gone */ }
					this.s = await this.reopen();
					opened = true;
					this.log("the loader's port is open again");
				}
				await this.drain(300);
				await this.hello({ retries: 1 });
				if (this.configured && this.v6 && this.v6.board !== this.configured.id) throw new StubError("the loader on this port serves another radio");
				return;
			} catch (e) {
				if (opened) this.s.lost = true;	// not this radio's: closed, and the next port opened, on the next try
				if (Date.now() + pause > end) {
					if (opened) try { await this.s.close?.(); } catch (err) { /* gone */ }
					throw e;
				}
				await sleep(pause);
				pause = Math.min(pause * 2, 2000);
			}
		}
	}

	async readExact(n, timeout) {
		const until = Date.now() + timeout;
		while (this.s.buf.length < n && Date.now() < until) await sleep(1);
		return this.s.take(Math.min(n, this.s.buf.length));
	}

	// ---- boot ROM

	// Resolves once the boot ROM greets the host (the radio was just switched on, or soft-reset). signal stops it.
	//
	// The ROM waits only about 48 ms for the answer, and a slow cable or USB hub can take longer than that to carry the
	// greeting in and the answer out. repeat (ms, slow cable mode): send the answer that often all along, so one is on
	// its way when the greeting goes out; only with the radio off at the start, since the firmware of a radio left on
	// would get it too. Resolves {answered}: true when the ROM took one of those (a NAK of a later one shows it, or the
	// greeting and ROM_REPEAT_AFTER ms of answers after it without the ROM giving up).
	//
	// The ROM giving up ends the wait with a code: rom-deaf when its greeting was seen and answers were on their way
	// (nothing the cable sends reaches the radio: no slower sending helps), rom-booted otherwise. rom-garbled: the
	// ROM's two frames came in a shape that can only be them, but not as their bytes (the cable reads the line wrong)
	async waitForRom(timeout, { signal, repeat = 0 } = {}) {
		const until = Date.now() + timeout;
		this.s.clear();
		// the answers go out in the background: a write that fails (the cable pulled) ends the wait with its error, and
		// is never left as an unhandled rejection
		let sending = Promise.resolve(), next = 0, heard = 0, failed = null, tail = null;
		let had = 0, bursts = [], seen = [];
		try {
			while (Date.now() < until) {
				if (signal?.aborted) throw new StubError("stopped");
				if (repeat && Date.now() >= next) {
					next = Date.now() + repeat;
					sending = sending.then(() => this.s.write(new Uint8Array(ROM_REPLY))).catch((e) => { failed ||= e; });
				}
				if (failed) throw failed;
				const b = this.s.buf;
				const now = Date.now();
				if (b.length > had) {
					const last = bursts[bursts.length - 1];
					if (last && now - last.end < BURST_GAP) { last.n += b.length - had; last.end = now; }
					else bursts.push({ at: now, end: now, n: b.length - had });
					seen.push(...b.subarray(had));
				}
				had = b.length;
				if (!heard && bursts.length && now - bursts[bursts.length - 1].end >= GROUP_QUIET) {
					const [one, two] = bursts;
					if (bursts.length === 2 && one.n >= GARBLED_MIN && two.n >= GARBLED_MIN
						&& two.at - one.at >= GARBLED_APART[0] && two.at - one.at <= GARBLED_APART[1]) {
						this.log(`two frames that are not the boot ROM's greeting: ${hexBytes(Uint8Array.from(seen.slice(0, 16)))}`);
						this.s.take(b.length);
						throw new StubError("the radio's boot ROM greeted, but the bytes came through the cable wrong: "
							+ "the cable reads the radio's line at the wrong rate or badly", "rom-garbled");
					}
					bursts = [];
					seen = [];
				}
				const at = find(b, ROM_HELLO);
				if (at >= 0) {
					this.s.take(at + ROM_HELLO.length);
					if (!repeat) return { answered: false };
					heard = Date.now();
					continue;
				}
				if (repeat && (find(b, ROM_NAK) >= 0 || (heard && !gaveUp(b) && Date.now() - heard >= ROM_REPEAT_AFTER))) {
					this.s.take(b.length);
					return { answered: true };
				}
				if (heard && gaveUp(b)) {
					this.log(`after the boot ROM greeting: ${hexBytes(b.subarray(0, 16))}`);
					this.s.take(b.length);
					throw new StubError("the radio's boot ROM greeted, but none of the answers sent ahead reached it and it started the firmware: "
						+ "the radio does not receive what the cable sends", "rom-deaf");
				}
				if (b.length >= 4 && signOffAt(b, b.length - 4)) {
					if (tail?.n !== b.length) tail = { n: b.length, at: Date.now() };
					else if (Date.now() - tail.at >= SIGN_OFF_QUIET) {
						this.s.take(b.length);
						throw new StubError(repeat ? "the radio started its firmware without taking the loader, even with the answer sent ahead"
							: "the radio started its firmware: its boot ROM's greeting did not come through", "rom-booted");
					}
				} else {
					tail = null;
				}
				if (b.length > 64 && !tail) this.s.take(b.length - 3);
				had = this.s.buf.length;
				await sleep(1);
			}
		} finally {
			await sending;
		}
		throw new StubError("the radio's boot ROM did not answer");
	}

	// The boot ROM's acknowledgement of `sent`, within timeout. A cable that echoes (some USB-serial cables loop TX back
	// to RX) puts an exact copy of the frame first: it is dropped and the reading goes on. Other bytes ahead of the ack
	// (a damaged echo, seen on a CH340 cable) are passed over: the ack is the last thing the ROM sends, so it counts
	// when the bytes end with it. A NAK or the ROM giving up ends the wait. {ok, got, late}: got is what came instead,
	// for the log and the error; late: the ROM gave up
	async romAck(sent, timeout) {
		const until = Date.now() + timeout;
		for (;;) {
			const b = this.s.buf;
			const n = Math.min(b.length, sent.length);
			let echo = n > 0;
			for (let k = 0; k < n && echo; k++) echo = b[k] === sent[k];
			if (echo && b.length >= sent.length && !romAcked(b, 0)) {
				this.s.take(sent.length);
				if (!this.echo) this.log("the cable echoes what the page sends; the echo is ignored");
				this.echo = true;
				continue;
			}
			const ends = (pat) => b.length >= 4 && pat.every((x, k) => b[b.length - 4 + k] === x);
			if (romAcked(b, b.length - 4) && !(echo && b.length < sent.length)) {
				if (b.length > 4) this.log(`before the boot ROM's acknowledgement: ${hexBytes(b.subarray(0, Math.min(16, b.length - 4)))}`);
				const ack = b.subarray(b.length - 4);
				if (!ROM_ACK.every((x, k) => ack[k] === x)) {
					if (!this.acksHigh) this.log(`the acknowledgement came as ${hexBytes(ack)}: the other side's UART runs fast; taken as the ack`);
					this.acksHigh++;
				}
				this.s.take(b.length);
				return { ok: true, got: null };
			}
			if (!echo && gaveUp(b, sent)) return { ok: false, late: true, got: this.s.take(Math.min(16, b.length)) };
			if (!echo && ends(ROM_NAK)) return { ok: false, got: this.s.take(Math.min(16, b.length)) };
			if (Date.now() >= until) return { ok: false, got: this.s.take(Math.min(16, b.length)) };
			await sleep(1);
		}
	}

	// What failed in the boot ROM load, with the bytes received, the cable and the ways out (the page offers the radio's
	// factory update mode next to Try Again: c7000ui.js factoryWay)
	romError(what, got) {
		const bytes = got?.length ? `received ${hexBytes(got)}` : "nothing received";
		const cable = this.cable ? `the ${this.cable} programming cable` : "the programming cable";
		// never the chip the user already has: an FTDI cable that failed is told to try a CP210x or PL2303 one
		const others = GOOD_CHIPS.filter((x) => x !== this.cable);
		const chips = `${others.slice(0, -1).join(", ")} or ${others[others.length - 1]}`;
		return new StubError(`${what} (${bytes}${this.echo ? "; the cable echoes" : ""}). The radio's boot ROM did not take the loader over ${cable}. `
			+ `Check that the plug is all the way in, try a cable with one of these chips: ${chips}, `
			+ (this.repeated ? "or install through the radio's factory update mode instead, which needs no load over the cable" : "or try the slow cable mode"));
	}

	// The ROM said it stopped waiting (its sign-off) before the answer to its greeting reached it
	romLate(got) {
		return new StubError(`the radio's boot ROM stopped waiting before the page's answer reached it (received ${hexBytes(got.subarray(0, 16))}). `
			+ (this.repeated ? "It did so even with the answer sent ahead" : "The cable or a USB hub carries it too slowly: try the slow cable mode"), "rom-late");
	}

	// Answer the ROM's greeting at once (it waits only about 48 ms), load the stub at `load` and start it. answered:
	// waitForRom's slow cable mode answered already. The ROM has no timeout once it took the answer (hardware-dm32.md 13.3)
	async loadThroughRom(image, load, progress = () => {}, { answered = false } = {}) {
		univFits(image, load);
		this.repeated = answered;
		const hello = new Uint8Array(ROM_REPLY);
		if (!answered) await this.s.write(hello);
		// the ROM's reply to it isn't needed; an echo of it shows the cable loops back. After slow cable mode the NAKs of
		// the answers still on their way come in too: they must be gone before block 0, so the page waits until the line
		// is quiet (the ROM has no timeout once it took the answer)
		await sleep(50);
		let reply = this.s.take(this.s.buf.length);
		for (let quiet = 0, until = Date.now() + 1500; answered && quiet < 100 && Date.now() < until; quiet += 10) {
			await sleep(10);
			if (this.s.buf.length) {
				reply = concat(reply, this.s.take(this.s.buf.length));
				quiet = -10;
			}
		}
		if (gaveUp(reply)) {
			this.log(`after the boot ROM greeting: ${hexBytes(reply.subarray(0, 16))}`);
			throw this.romLate(reply);
		}
		if (find(reply, hello) >= 0) {
			this.echo = true;
			this.log("the cable echoes what the page sends; the echo is ignored");
		}
		if (reply.length) this.log(`after the boot ROM greeting: ${hexBytes(reply.subarray(0, 16))}`);
		const padded = new Uint8Array(Math.ceil(image.length / ROM_BLOCK) * ROM_BLOCK).fill(0xFF);
		padded.set(image);
		const blocks = padded.length / ROM_BLOCK;
		this.log(`boot ROM answered; loading the ${padded.length}-byte stub (${blocks} blocks)`);
		for (let i = 0; i < blocks; i++) {
			const payload = concat(be32(load + i * ROM_BLOCK), new Uint8Array([0, 0, 0, 0x40]), padded.subarray(i * ROM_BLOCK, (i + 1) * ROM_BLOCK));
			let ok = false, got = null;
			for (let attempt = 0; attempt < 3 && !ok; attempt++) {	// a write to a fixed address: sending it again is safe
				this.s.clear();
				const frame = romCmd(0x18, payload);
				await this.s.write(frame);
				const r = await this.romAck(frame, 1000);
				ok = r.ok;
				got = r.got;
				if (!ok && r.late) throw this.romLate(got);
				if (!ok) this.log(`stub block ${i} not acknowledged (${got?.length ? `received ${hexBytes(got)}` : "nothing received"}), sending it again`);
			}
			if (!ok) throw this.romError(`stub block ${i} was not acknowledged`, got);
			progress(i + 1, blocks);
		}
		this.s.clear();
		const go = romCmd(0x1B, be32(load));
		await this.s.write(go);
		const r = await this.romAck(go, 1000);
		if (!r.ok) {
			this.log(`start command not acknowledged (${r.got?.length ? `received ${hexBytes(r.got)}` : "nothing received"})`);
			throw this.romError("the start command was not acknowledged", r.got);
		}
		await this.helloWithin(3000, "the stub was started but does not answer");
	}

	// ---- entry from RadioFoundry (debug link STUB, docs/spec/debuglink.md 3.18)

	// {load, size, chunk} when the running RadioFoundry offers stub entry, null when it doesn't (built without
	// CONFIG_STUB_ENTRY: it refuses the command). strict: no answer throws instead of giving null. A port that went
	// away (the radio switched off or into update mode since it was connected) once read as "built without" on a
	// build that had stub entry
	static async rfoundryOffer(link, { strict = false } = {}) {
		let r;
		try {
			r = await link.request(DL_STUB, new Uint8Array([0]));
		} catch (e) {
			if (!strict || (e instanceof LinkError && /status/.test(e.message))) return null;
			throw new StubError(`RadioFoundry does not answer on this port (${e.message}): check that the radio is on and running RadioFoundry, then connect again`);
		}
		if (r.length < 14 || u32le(r, 0) !== STUB_MAGIC) return null;
		return { load: u32le(r, 4), size: u32le(r, 8), chunk: Math.min(r[12] | (r[13] << 8), 59) };
	}

	// End the first SoC's pass-through (passTo): the exit sequence in a write of its own between two quiet spells
	async bridgeExit() {
		await sleep(BRIDGE_QUIET_MS);
		await this.s.write(new Uint8Array(BRIDGE_EXIT));
		await sleep(BRIDGE_QUIET_MS);
	}

	// The second SoC through this stub, running on the first (docs/spec/rx2-link.md 4.2): the first SoC's UART to it gets
	// its pins (bridge.mux: address, bits to set), the stub passes the cable through (PASS), and the rx2 STUB frame sends
	// the second SoC's RadioFoundry to its first stage, which then offers the boot ROM's handshake (waitForRom). A
	// second SoC still in a stub from an earlier run is silent instead. Throws when the stub has no PASS
	async passTo(bridge) {
		const [addr, bits] = bridge.mux;
		const hz = this.s.setBaud ? this.uartHz || Math.round((await this.timerHz(300)) / 1e6) * 1e6 : 0;
		const v = u32le(await this.peek(addr, 4), 0);
		if (((v & bits) >>> 0) !== bits) await this.poke(addr, le32((v | bits) >>> 0));
		this.passing = true;	// a lost reply may still have started it: passExit ends it
		try {
			// no retry: once the stub passes, a second request would reach the other SoC
			await this.request(OP_PASS, concat(be32(bridge.uart), be32(PASS_IDLE_MS), be32(PASS_GUARD_MS)), { retries: 0 });
		} catch (e) {
			if (e.status) this.passing = false;
			throw e.status ? new StubError("the loader on the radio's main chip is older and cannot reach the second one: reload the page") : e;
		}
		this.log("the loader passes the cable to the second chip");
		await this.passRate(hz);
		await this.s.write(rx2Frame(RX2_STUB, 0, le32(RX2_STUB_MAGIC)));
	}

	// The cable at the UARTs' rate while the first SoC's stub passes (docs/spec/rx2-link.md 4.2 step 3): hz, the stub's
	// clock (0: measured here, through whichever stub answers). The home rate stays on the stream, so whichever Stub ends
	// the pass (passExit) puts it back
	async passRate(hz = 0) {
		if (!this.s.setBaud || this.s.passHome) return;
		const home = this.s.baud || 115200;
		const rate = wholeRate(hz || Math.round((await this.timerHz(300)) / 1e6) * 1e6, home);
		this.s.pace = Math.floor((rate || home) * PASS_PACE);
		if (rate && Math.abs(rate - home) > home * PASS_RATE_SLACK) {
			await this.s.setBaud(rate);
			this.s.passHome = home;
			this.log(`the cable runs at ${rate} baud while it passes`);
		}
	}

	// Give the cable back to the first SoC's stub (passTo): the exit sequence alone, then its 05 + 1 and a HELLO. The
	// profile it was configured with stays (configured is the caller's to restore). True when it answered
	async passExit() {
		this.passing = false;
		this.s.pace = 0;
		await this.bridgeExit();
		if (this.s.passHome) {	// the first SoC's stub at home takes the cable's own rate, as before PASS
			const home = this.s.passHome;
			this.s.passHome = null;
			await this.s.setBaud(home);
		}
		const want = [0x02, OK, 0x00, 0x01, 0x01, 0x03, 0x01];
		const until = Date.now() + 1500;
		let buf = [];
		while (Date.now() < until) {
			const b = await this.readExact(1, 50);
			if (!b.length) continue;
			buf = buf.concat([...b]).slice(-want.length);
			if (buf.length === want.length && buf.every((x, i) => x === want[i])) {
				await this.hello({ retries: 2 });
				return true;
			}
		}
		return false;
	}

	// The second SoC's state, from RadioFoundry on the first: RX2_F flags, or null when it doesn't say
	static async secondState(link) {
		try {
			return (await link.request(DL_RX2, new Uint8Array([0])))[0];
		} catch (e) {
			return null;
		}
	}

	// entry: where RadioFoundry jumps (the offered load address unless the stub runs elsewhere, as the STM32F4 one does)
	async enterFromRFoundry(image, progress = () => {}, { entry = null } = {}) {
		const link = new Link(this.s);
		const dl = async (payload, what) => {
			let last;
			for (let i = 0; i < 4; i++) {	// every request names its own offset or state: a resend is safe
				try {
					return await link.request(DL_STUB, payload);
				} catch (e) {
					last = e;
					if (!(e instanceof LinkError) || /status/.test(e.message)) break;
				}
			}
			throw new StubError(`RadioFoundry refused ${what} (${last?.message})`);
		};
		const offer = await Stub.rfoundryOffer(link, { strict: true });
		if (!offer) throw new StubError("this RadioFoundry build cannot hand over to the loader (built without CONFIG_STUB_ENTRY)");
		if (image.length > offer.size) throw new StubError(`the stub (${image.length} bytes) does not fit RadioFoundry's free RAM (${offer.size} bytes)`);
		if (entry === null) univFits(image, offer.load, [offer.load, offer.size]);
		this.log(`RadioFoundry offers ${offer.size} bytes of RAM at 0x${offer.load.toString(16)}; sending the ${image.length}-byte stub`);
		await dl(concat(new Uint8Array([1]), le32(STUB_MAGIC), le32(image.length), le32(crc32(image)), le32(entry ?? offer.load)), "the stub transfer");
		for (let off = 0; off < image.length; off += offer.chunk) {
			await dl(concat(new Uint8Array([2]), le32(off), image.subarray(off, off + offer.chunk)), `the chunk at ${off}`);
			progress(Math.min(off + offer.chunk, image.length), image.length);
		}
		// Refused (7) with reason 1: the radio's watchdog runs and this loader doesn't feed it (an older copy of the site)
		await dl(concat(new Uint8Array([3]), le32(STUB_MAGIC)), "to start the loader (image incomplete or CRC mismatch; status 7: this firmware needs a newer loader, reload the page)");
		this.log("RadioFoundry is jumping to the stub");
		this.jumped = true;
		await this.afterJump();
	}

	async afterJump() {
		await sleep(300);
		await this.drain(300);
		await this.helloWithin(3000, "RadioFoundry jumped to the stub but it does not answer: switch the radio off and on, then connect again");
	}

	// ---- stub frames: 02 op len(2) chk 03 payload -> 02 status len(2) chk 03 payload

	async request(op, payload = new Uint8Array(0), { retries = this.retries, timeout = 1000 } = {}) {
		const frame = concat(new Uint8Array([0x02, op, payload.length >> 8, payload.length & 0xFF, sum8(payload), 0x03]), payload);
		let why = "";
		for (let attempt = 0; attempt <= retries; attempt++) {
			this.s.clear();
			await this.s.write(frame);
			const hdr = await this.readExact(6, timeout);
			if (hdr.length !== 6 || hdr[0] !== 0x02 || hdr[5] !== 0x03) why = "no or malformed reply header";
			else {
				const n = (hdr[2] << 8) | hdr[3];
				const body = await this.readExact(n, 500 + n * 0.2);
				if (body.length !== n) why = `reply short (${body.length} of ${n} bytes)`;
				else if (sum8(body) !== hdr[4]) why = "reply checksum";
				else if (hdr[1] === OK) return body;
				else if (hdr[1] === BADSUM) why = "the radio saw a bad request checksum";
				else throw Object.assign(new StubError(`stub op 0x${op.toString(16)} refused: status 0x${hdr[1].toString(16)}`), { status: hdr[1] });
			}
			this.retried++;
			if (attempt < retries) {
				this.log(`op 0x${op.toString(16)}: ${why}, again (${attempt + 1} of ${retries})`);
				await sleep(20);
			}
		}
		throw Object.assign(new StubError(`op 0x${op.toString(16)}: no clean reply after ${retries + 1} tries (${why})`), { transport: true });
	}

	// The write resolves once the bytes are handed to the cable's driver, not once they are on the line: wait out the
	// frame at the line rate and the driver's queue, or a port closed next (Restart Radio) discards it and the radio stays
	// in the stub
	async sendNoReply(op, payload) {
		this.s.clear();
		const frame = concat(new Uint8Array([0x02, op, payload.length >> 8, payload.length & 0xFF, sum8(payload), 0x03]), payload);
		await this.s.write(frame);
		await sleep(NOREPLY_DRAIN_MS + Math.ceil((frame.length * 10 * 1000) / (this.s.baud || 115200)));
	}

	async hello({ retries = 0 } = {}) {
		const r = await this.request(0x01, new Uint8Array(0), { retries });
		if (String.fromCharCode(...r.subarray(0, 6)) !== "C7STUB") throw new StubError("unexpected hello");
		this.info = { version: r[6], maxPayload: (r[7] << 8) | r[8] };
		this.sectorOp = r[6] >= WRITE_VERSION;
		const g = (o) => ((r[o] << 24) | (r[o + 1] << 16) | (r[o + 2] << 8) | r[o + 3]) >>> 0;
		this.v6 = r.length >= 43 && r[6] >= 6 ? { load: g(9), board: r[17], flags: r[18], run: g(19), image: g(23), bssEnd: g(27),
			stackLo: g(31), stackTop: g(35), stackUsed: g(39) } : null;
		return this.info;
	}

	// Send the board's profile to the universal stub (CONFIG, op 0x0D: clock, power latch and key pins, LEDs, board id,
	// flags, the UART this request came in on) and check the echo in the next HELLO. Writes wait for this. The clock is
	// the APB clock, measured (24 MHz under the boot ROM, 36 MHz on the DB25-D, 84 MHz under RadioFoundry on the DM-32UV and
	// DM-1801 Pro). An older stub has no CONFIG. The LED pins: the profile's, else the stub's own.
	async configure(profile, led = profile?.led || DEFAULT_LED) {
		if (profile?.protect) this.protect = profile.protect;
		if (profile && "rom_entry" in profile) this.romEntry = profile.rom_entry ?? null;
		if (!this.v6) return;
		if (this.v6.board && this.v6.board === profile.id && this.v6.flags === (profile.nand ? 1 : 0)) {
			this.configured = profile;
			return;
		}
		let hz = await this.timerHz(300);
		if (!(hz > 1e6 && hz < 4e8)) throw new StubError("the radio's timer rate can't be right: not configuring the loader");
		hz = Math.round(hz / 1e6) * 1e6;	// every APB clock here is whole MHz
		this.uartHz = hz;
		await this.request(0x0D, concat(be32(hz), be32(hz), new Uint8Array([profile.latch, profile.key, led.red, led.green, profile.id,
			profile.nand ? 1 : 0, 3, 0])));
		await this.hello({ retries: this.retries });	// a request like any other here: a damaged reply is asked for again
		if (!this.v6 || this.v6.board !== profile.id || this.v6.flags !== (profile.nand ? 1 : 0))
			throw new StubError("the loader did not take the radio's configuration: nothing was written");
		this.configured = profile;
		this.log(`loader configured (board ${profile.id}, clock ${(hz / 1e6).toFixed(1)} MHz); runs at 0x${this.v6.run.toString(16)}-0x${this.v6.stackTop.toString(16)}, stack ${this.v6.stackUsed} of ${this.v6.stackTop - this.v6.stackLo} bytes used`);
	}

	async helloWithin(ms, message) {
		const until = Date.now() + ms;
		for (;;) {
			try {
				const i = await this.hello();
				this.log(`stub v${i.version} running (max payload ${i.maxPayload})`);
				return i;
			} catch (e) {
				if (Date.now() > until) throw new StubError(message);
			}
		}
	}

	// A stub left running by an earlier run (the radio still in loader mode)
	async attach() {
		await this.drain(300);
		try {
			return await this.hello();
		} catch (e) {
			return null;
		}
	}

	// Drop what the stub still streams until the line has been quiet for `quiet` ms: true once it is. The longest
	// thing a stub still sends is the rest of one read (WINDOW sectors, under 6 s at 115200 baud), so a line that is
	// not quiet after limits.drain carries data nothing asked for: a faulty cable or adapter, a plug half in, or a
	// device that talks by itself. The wait ends there (false) with what came in this.noise, where it once never ended
	async drain(quiet = 400, limit = limits.drain) {
		const t0 = Date.now();
		let bytes = 0;
		for (;;) {
			this.s.clear();
			await sleep(quiet);
			if (!this.s.buf.length) return true;
			bytes += this.s.buf.length;
			const ms = Date.now() - t0;
			if (ms >= limit) {
				this.noise = { bytes, ms };
				this.log(`the line never went quiet: ${bytes} bytes in ${(ms / 1000).toFixed(1)} s that nothing asked for`);
				return false;
			}
		}
	}

	peek(addr, n) { return this.request(0x02, concat(be32(addr), be16(n))); }
	poke(addr, data) { return this.request(0x03, concat(be32(addr), data)); }

	async spi(mem, tx, rxLen, opts = {}) {
		const m = MEM[mem];
		const r = await this.request(0x05, concat(be32(m.base), memArgs(m), be16(tx.length), be16(rxLen), tx), opts);
		if (r.length !== rxLen) throw new StubError(`SPI reply is ${r.length} bytes, wanted ${rxLen}`);
		return r;
	}

	// The JEDEC ID; refuses a chip that doesn't answer (chip select or cable wrong). An SPI NAND answers 0x9F after a
	// dummy byte, with its maker and device
	async checkId(mem) {
		const id = MEM[mem].nand ? await this.spi(mem, new Uint8Array([0x9F, 0x00]), 2) : await this.spi(mem, new Uint8Array([0x9F]), 3);
		const hexId = [...id].map((b) => b.toString(16).padStart(2, "0")).join("");
		if (/^(ff)+$|^(00)+$/.test(hexId)) throw new StubError(`the ${MEM[mem].name} chip does not answer (${hexId})`);
		return hexId;
	}

	// [{crc, blank}] for `count` sectors from addr, computed by the radio: no flash data crosses the cable
	async sums(mem, addr, count) {
		const m = MEM[mem];
		const r = await this.request(0x07, concat(be32(m.base), memArgs(m, true), be32(addr), be16(count)), { timeout: 1000 + count * 150 });
		if (r.length !== count * 5) throw new StubError(`sector sums reply is ${r.length} bytes, wanted ${count * 5}`);
		return Array.from({ length: count }, (_, i) => ({ crc: u32be(r, i * 5), blank: r[i * 5 + 4] === 1 }));
	}

	// Sector addresses in [start, start + data.length) where the flash differs from data, by CRC. ecc: a NAND's sectors
	// whose ECC fails (Stub.dump), which have no CRC of the radio's: a window holding one is summed sector by sector
	// without them, and a sector that fails its ECC only now counts as differing (read again, it joins them)
	async verify(mem, data, start = 0, progress = () => {}, { ecc = null } = {}) {
		if (start % SECTOR || data.length % SECTOR) throw new StubError("verify needs whole 4 KB sectors");
		const bad = [];
		const end = start + data.length;
		for (let w = start; w < end; w += WINDOW * SECTOR) {
			const count = Math.min(WINDOW, (end - w) / SECTOR);
			let sums;
			try {
				sums = await this.sums(mem, w, count);
			} catch (e) {
				if (!ecc || e.status !== ECC) throw e;
				sums = [];
				for (let a = w; a < w + count * SECTOR; a += SECTOR) {
					if (ecc.has(a)) sums.push(null);
					else sums.push(await this.sums(mem, a, 1).then((r) => r[0], (e1) => { if (e1.status !== ECC) throw e1; return { crc: -1 }; }));
				}
			}
			sums.forEach((sum, i) => {
				const off = w + i * SECTOR - start;
				if (sum && crc32(data.subarray(off, off + SECTOR)) !== sum.crc) bad.push(w + i * SECTOR);
			});
			progress(Math.min(w + WINDOW * SECTOR, end) - start, data.length);
		}
		return bad;
	}

	async readFrame(timeout) {
		const hdr = await this.readExact(6, timeout);
		if (hdr.length !== 6 || hdr[0] !== 0x02 || hdr[5] !== 0x03) throw new FrameError("no or malformed frame header");
		const n = (hdr[2] << 8) | hdr[3];
		const body = await this.readExact(n, 500 + n * 0.2);
		if (body.length !== n) throw new FrameError(`frame short (${body.length} of ${n} bytes)`);
		if (sum8(body) !== hdr[4]) throw new FrameError("frame checksum");
		return [hdr[1], body];
	}

	// Read [start, end) of a memory. The radio sends each sector blank (a flag), LZ4-compressed or raw with its CRC-32;
	// a sector that doesn't match is asked for again, uncompressed from the second try. A record carries no address, so
	// one left over from a request cut short could pass for another sector: at the end every sector is checked against
	// the radio's own CRCs (op 07) and read again until it matches. A NAND sector whose ECC fails is taken as the chip
	// holds it (nandRaw), without a CRC to check it by; this.ecc lists them after the read. progress(done, total, stats)
	async dump(mem, start, end, { progress = () => {}, onRetry = () => {}, signal, compress = true } = {}) {
		const m = MEM[mem];
		const size = this.size[mem] || m.size;
		if (!(start >= 0 && start < end && end <= size)) throw new StubError(`${m.name} range must lie within 0..0x${size.toString(16)}`);
		await this.checkId(mem);
		const lo = Math.floor(start / SECTOR) * SECTOR, hi = Math.ceil(end / SECTOR) * SECTOR;
		const full = new Uint8Array(hi - lo);
		const stats = { blank: 0, packed: 0, wire: 0 };
		const ecc = m.nand ? new Set() : null;
		await this.readSectors(m, full, lo, lo, hi, { compress, signal, stats, ecc,
			progress: (sa) => progress(Math.min(sa, end) - start, end - start, stats), onRetry });
		for (let pass = 0; ; pass++) {
			const bad = await this.verify(mem, full, lo, () => {}, { ecc });
			if (!bad.length) break;
			if (pass >= this.retries) throw new StubError(`0x${bad[0].toString(16)}: the read does not match the radio's checksum after ${pass + 1} tries`);
			this.log(`${bad.length} sector(s) read wrong (first 0x${bad[0].toString(16)}), reading them again`);
			this.retried += bad.length;
			for (const sa of bad) await this.readSectors(m, full, lo, sa, sa + SECTOR, { compress: false, signal, stats, ecc, onRetry });
		}
		this.stats = stats;
		this.ecc = ecc ? [...ecc].sort((a, b) => a - b) : [];
		// a whole memory is returned as read: a NAND's copy would hold its size twice
		return start === lo && end === hi ? full : full.slice(start - lo, end - lo);
	}

	// Sectors [from, to) into full (which starts at base), resuming where a damaged frame stopped
	async readSectors(m, full, base, from, to, { compress, signal, stats, ecc = null, progress = () => {}, onRetry = () => {} }) {
		let sa = from, fails = 0, want = compress;
		while (sa < to) {
			if (signal?.aborted) throw new StubError("stopped");
			const count = Math.min(PACK, (to - sa) / SECTOR);
			try {
				for await (const { crc, method, data } of this.sectors(m, sa, count, want, ecc)) {
					const sec = unpack(crc, method, data);
					if (!sec) throw new FrameError(`0x${sa.toString(16)}: sector does not match the radio's CRC`);
					stats.blank += method === 2;
					stats.packed += method === 1;
					stats.wire += data.length;
					full.set(sec, sa - base);
					sa += SECTOR;
					fails = 0;
					want = compress;
					progress(sa);
				}
			} catch (e) {
				if (e instanceof EccError) {
					// the frames before it came through; the stub sends nothing after its error
					full.set(await this.nandRaw(sa), sa - base);
					ecc.add(sa);
					this.log(`0x${sa.toString(16)}: the NAND's ECC can't correct this sector; kept as the chip holds it`);
					sa += SECTOR;
					fails = 0;
					want = compress;
					progress(sa);
					continue;
				}
				if (!(e instanceof FrameError)) throw e;
				fails++;
				this.retried++;
				if (fails > this.retries) throw new StubError(`0x${sa.toString(16)}: no clean read after ${fails} tries (${e.message})`);
				this.log(`0x${sa.toString(16)}: ${e.message}, resuming here (${fails} of ${this.retries})`);
				// the first retry is routine; from the second the user is told, and the next good sector clears it (progress)
				if (fails >= 2) onRetry(fails, this.retries, sa);
				await this.drain();
				want = compress && fails < 2;
			}
		}
	}

	// The 4 KB at addr of the SPI NAND as the chip holds it, whatever its ECC says, by generic SPI requests: for each 2 KB
	// page a page read (0x13 and the page), the status feature (0x0F 0xC0) until it is not busy, then the cache (0x03, a
	// column, a dummy byte) in halves that fit a reply: the standard SPI NAND commands, as the stub's own NAND reads use
	// them. Read twice; both must be the same
	async nandRaw(addr) {
		const once = async () => {
			const out = new Uint8Array(SECTOR);
			for (let h = 0; h < SECTOR / NAND_PAGE; h++) {
				const pg = (addr + h * NAND_PAGE) / NAND_PAGE;
				await this.spi("nand", new Uint8Array([0x13, (pg >> 16) & 0xFF, (pg >> 8) & 0xFF, pg & 0xFF]), 0);
				for (let n = 0; (await this.spi("nand", new Uint8Array([0x0F, 0xC0]), 1))[0] & 1; n++)
					if (n >= 50) throw new StubError(`0x${addr.toString(16)}: the NAND stays busy after a page read`);
				for (let col = 0; col < NAND_PAGE; col += 1024)
					out.set(await this.spi("nand", new Uint8Array([0x03, col >> 8, col & 0xFF, 0]), 1024), h * NAND_PAGE + col);
			}
			return out;
		};
		for (let i = 0; i <= this.retries; i++) {
			const a = await once(), b = await once();
			if (a.every((x, k) => x === b[k])) return a;
		}
		throw new StubError(`0x${addr.toString(16)}: the NAND's ECC fails here and the page reads differently each time`);
	}

	// ---- writes (generic SPI flash ops: write enable 06, status 05, sector erase 20, page program 02)

	async status(mem) { return (await this.spi(mem, new Uint8Array([0x05]), 1))[0]; }

	async waitReady(mem, what, timeout) {
		const until = Date.now() + timeout;
		for (;;) {
			const st = await this.status(mem);
			if (!(st & 1)) return st;
			if (Date.now() > until) throw new StubError(`${what}: flash still busy after ${timeout / 1000} s`);
		}
	}

	// The last check before a flash command goes out, whoever built it (stubtool.py _guard): a sector erase or page
	// program must miss the protected regions, a chip erase is refused on a memory that has any
	guard(mem, tx) {
		const m = { progmem: "progmem", q128: "data" }[mem];
		const op = tx[0], a = (tx[1] << 16) | (tx[2] << 8) | tx[3];
		try {
			if (op === 0x60 || op === 0xC7) protect.checkWhole(this.protect, m);
			else if (op === 0x20 || op === 0x52 || op === 0xD8) {
				const n = { 0x20: SECTOR, 0x52: 0x8000, 0xD8: 0x10000 }[op];
				protect.check(this.protect, m, a - (a % n), a - (a % n) + n, "erase");
			} else if (op === 0x02) protect.check(this.protect, m, a, a + Math.max(tx.length - 4, 1), "program");
		} catch (e) {
			throw new StubError(e.message);
		}
	}

	async writeCmd(mem, tx, what, timeout) {
		if (MEM[mem].nand) throw new StubError("the NAND is only read here");
		this.guard(mem, tx);
		await this.spi(mem, new Uint8Array([0x06]), 0);
		const st = await this.status(mem);
		if (!(st & 2)) throw new StubError(`${what}: write enable did not stick (status 0x${st.toString(16)}): chip write-protected?`);
		await this.spi(mem, tx, 0);
		await this.waitReady(mem, what, timeout);
	}

	// The application's start sector (writeProgram erased it first): all but its first page, checked by CRC, then the
	// first page alone (page program 0x02, no erase). A stop before that last page leaves the first page blank, which
	// committed() reads as not committed, and a body that went in wrong never gets the first page over it. Resolves the
	// radio's CRC of the whole sector
	async writeStartSector(addr, data) {
		const rest = data.slice();
		rest.fill(0xFF, 0, PAGE);
		const body = (await this.writeSector(addr, rest)) ?? (await this.sums("progmem", addr, 1))[0].crc;
		if (body !== crc32(rest)) return body;	// the caller writes the sector again, its first page still blank
		const head = data.subarray(0, PAGE);
		if (!isBlank(head)) await this.writeCmd("progmem", concat(new Uint8Array([0x02, (addr >> 16) & 0xFF, (addr >> 8) & 0xFF, addr & 0xFF]), head), `program 0x${addr.toString(16)}`, 1000);
		return (await this.sums("progmem", addr, 1))[0].crc;
	}

	// Erase the program flash sector at addr and program data into it. A protocol 7 stub does all of it in one request
	// (op 0x0E) and answers with the CRC-32 it reads back; an older one takes write enable, status, command and busy
	// polls as separate SPI requests, four or more per page. Resolves the radio's CRC, or null when only a SUMS can tell
	async writeSector(addr, data) {
		if (this.sectorOp) {
			const m = MEM.progmem;
			const payload = concat(be32(m.base), memArgs(m), be32(addr), isBlank(data) ? new Uint8Array(0) : data);
			let r;
			try {	// the frame's time on the wire, then erase and program (worst case about 2 s)
				r = await this.request(0x0E, payload, { timeout: 4000 + Math.ceil((payload.length * 10 * 1000) / (this.s.baud || 115200)) });
			} catch (e) {
				if (e.status === NOWEL) throw new StubError(`write 0x${addr.toString(16)}: write enable did not stick: chip write-protected?`);
				if (e.status === SPITIMEOUT) throw new StubError(`write 0x${addr.toString(16)}: the flash stayed busy past its erase or program time`);
				throw e;
			}
			if (r.length !== 4) throw new StubError(`write 0x${addr.toString(16)}: reply is ${r.length} bytes, wanted 4`);
			return u32be(r, 0);
		}
		const a3 = (a) => new Uint8Array([(a >> 16) & 0xFF, (a >> 8) & 0xFF, a & 0xFF]);
		await this.writeCmd("progmem", concat(new Uint8Array([0x20]), a3(addr)), `erase 0x${addr.toString(16)}`, 3000);
		for (let p = 0; p < SECTOR; p += PAGE) {
			const page = data.subarray(p, p + PAGE);
			if (!isBlank(page)) await this.writeCmd("progmem", concat(new Uint8Array([0x02]), a3(addr + p), page), `program 0x${(addr + p).toString(16)}`, 1000);
		}
		return null;
	}

	// Program `data` (whole sectors) into the program flash at `start`, which must lie in the application area
	// [appStart, appEnd). Only sectors whose CRC differs are written; each is read back by CRC at once and written
	// again (up to 3 times) when it doesn't match, the first sector of the application last, so the radio only has a
	// start address when everything else is in place. A final CRC pass over the whole range ends it.
	// A protected region of the board (this.protect) refuses the write before anything is erased; with carve (a
	// restore) its sectors are left as the radio has them instead ("kept") and the rest is written.
	// romFlag (a board the boot ROM starts directly): async () => the flag sector at 0 as it must be (romFlagSector, or a
	// restore's own). It goes in while the start sector is blank, which comes back last, so committed() covers both.
	// onSector(addr, state): "todo" | "same" | "kept" | "writing" | "retry" | "written"
	async writeProgram(data, start, { appStart, appEnd, onSector = () => {}, signal, carve = false, romFlag = null } = {}) {
		if (start % SECTOR || data.length % SECTOR || !data.length) throw refusal("writes are whole 4 KB sectors");
		if (start < appStart || start + data.length > appEnd) throw refusal(`refusing to write outside the application area 0x${appStart.toString(16)}..0x${appEnd.toString(16)}`);
		if (!carve) {
			try {
				protect.check(this.protect, "progmem", start, start + data.length);
			} catch (e) {
				throw refusal(e.message);
			}
		}
		const kept = (a) => protect.overlapping(this.protect, "progmem", a, a + SECTOR).length > 0;
		await this.readState(appStart);	// first, before any step that can fail: an earlier install that stopped
		if (this.v6 && !this.configured) throw refusal("the loader's radio configuration is not confirmed: refusing to write");
		await this.checkId("progmem");
		const todo = (await this.verify("progmem", data, start)).filter((a) => !kept(a));
		let flag = romFlag ? await romFlag() : null;
		if (flag && !(await this.verify("progmem", flag, 0)).length) flag = null;
		if (flag) {
			try {
				protect.check(this.protect, "progmem", 0, SECTOR);	// before the link check and any erase
			} catch (e) {
				throw refusal(e.message);
			}
		}
		// the application's start sector goes blank first and comes back last: until the end the radio has no start
		// address (committed() reads that from the flash) rather than an old one over half-new code, or a flag
		// naming an entry not yet written
		const startHere = appStart >= start && appStart < start + data.length && !kept(appStart);
		if ((todo.length || flag) && startHere && !todo.includes(appStart)) todo.unshift(appStart);
		if (romFlag) onSector(0, flag ? "todo" : "same");
		for (let a = start; a < start + data.length; a += SECTOR) onSector(a, kept(a) ? "kept" : todo.includes(a) ? "todo" : "same");
		// no start sector written here (a restore that keeps it): the flag goes last, and committed() wants it in
		const order = todo.filter((a) => a !== appStart).concat(todo.includes(appStart) ? [appStart] : flag ? [0] : []);
		if (order.length && !this.linkChecked) {
			await this.checkLink();	// nothing erased yet: a damaging link stops here
			this.linkChecked = true;
		}
		const blank = !todo.includes(appStart) || (await this.sums("progmem", appStart, 1))[0].blank;
		if (order.length) this.touched = this.runWrote = true;	// right before the first erase
		if (!blank) await this.writeSector(appStart, new Uint8Array(SECTOR).fill(0xFF));
		for (const a of order) {
			if (signal?.aborted) throw new StubError("stopped");
			if ((a === appStart || a === 0) && flag) {
				onSector(0, "writing");
				await this.writeRomFlag(null, { sector: flag });
				onSector(0, "written");
				if (a === 0) continue;
			}
			const sec = data.subarray(a - start, a - start + SECTOR);
			for (let attempt = 1; ; attempt++) {
				onSector(a, attempt === 1 ? "writing" : "retry");
				const crc = a === appStart ? await this.writeStartSector(a, sec) : (await this.writeSector(a, sec)) ?? (await this.sums("progmem", a, 1))[0].crc;
				if (crc === crc32(sec)) break;
				this.log(`0x${a.toString(16)}: read back differs, writing it again (${attempt} of 3)`);
				if (attempt === 3) throw new StubError(`0x${a.toString(16)}: the sector reads back wrong after 3 writes`);
			}
			onSector(a, "written");
		}
		const bad = todo.length ? (await this.verify("progmem", data, start)).filter((a) => !kept(a)) : [];
		if (bad.length) throw new StubError(`verify after write: sectors differ at ${bad.map((x) => "0x" + x.toString(16)).join(", ")}`);
		this.flagPlan = null;
		if (order.length) this.touched = false;	// the commit (and the flag) written and verified: complete again
		return { written: todo.length + (flag ? 1 : 0), same: data.length / SECTOR - todo.length };
	}

	// The one "may be incomplete" fact: the radio read uncommitted at the start of this run (readState), or an erase
	// went out since. Every message and every way out of the loader decides from this (stubtool.py may_be_incomplete)
	mayBeIncomplete() {
		return this.touched;
	}

	// Read from the radio before any step of a write that can fail. A read that fails leaves the fact as it was: only
	// an erase of ours makes a radio maybe incomplete
	async readState(appStart) {
		this.touched = !(await this.committed(appStart));
	}

	// The application's first page holds something: an install that stopped part way leaves it blank (writeProgram
	// erases the start sector first, writes it last and its first page last of all, writeStartSector), and so does a
	// radio whose application was erased. The HR_C7000 application has no vector table to check (its first bytes are
	// code), so the page written last is the mark. On a board the boot ROM starts directly (romEntry) sector 0 must hold
	// a flag naming some entry: the original firmware's counts too (a radio never installed, or restored). Only
	// writeProgram wants this entry, and checks the flag it wrote
	async committed(appStart) {
		// a plain SPI read, as stubtool.py's, so the id check can't stand between an install and this fact
		if (isBlank(await this.spi("progmem", new Uint8Array([0x03, (appStart >> 16) & 0xFF, (appStart >> 8) & 0xFF, appStart & 0xFF]), PAGE))) return false;
		if (this.romEntry === null) return true;
		const head = await this.spi("progmem", new Uint8Array([0x03, 0, 0, 0]), 8);
		return hasRomFlag(head) && u32le(head, 4) !== 0xFFFFFFFF;
	}

	// Leave the loader into the radio's firmware, only once the flash shows the application's start sector in place
	// (committed). A radio whose state can't be read is not restarted either: the read's error stands (fails closed)
	// The one way out of the loader (stubtool.py leave_loader): every restart goes through it
	async restartFirmware(appStart) {
		this.resetSent = false;
		// a read that fails here leaves the fact as it was: a verified install whose restart lost the link is complete
		if (!(await this.committed(appStart))) this.touched = true;
		if (this.mayBeIncomplete()) throw refusal("the radio has no complete firmware: an install stopped part way, so the radio was not restarted");
		this.resetSent = true;
		await this.resetChip();
	}

	// The boot ROM's flag sector at program flash 0, on a board the boot ROM starts directly (stubtool.py
	// write_rom_flag): made to name entry, or, with sector, made that sector (a restore: the backup's own flag sector,
	// which must start with the flag). writeProgram (romFlag) writes it while the application's start sector is blank,
	// which comes back last. Only that one sector is written; a protected region over it refuses it. Resolves true
	// when it was written, false when it already held that.
	async writeRomFlag(entry, { sector = null } = {}) {
		if (sector ? sector.length !== SECTOR || !hasRomFlag(sector) : !Number.isInteger(entry)) throw new StubError("not a boot ROM flag sector");
		try {
			protect.check(this.protect, "progmem", 0, SECTOR);
		} catch (e) {
			throw new StubError(e.message);
		}
		if (this.v6 && !this.configured) throw new StubError("the loader's radio configuration is not confirmed: refusing to write");
		const want = sector || romFlagSector(await this.dump("progmem", 0, SECTOR), entry);
		if (!(await this.verify("progmem", want, 0)).length) return false;	// by CRC: sector 0 read once per run
		for (let attempt = 1; ; attempt++) {
			const crc = (await this.writeSector(0, want)) ?? (await this.sums("progmem", 0, 1))[0].crc;
			if (crc === crc32(want)) break;
			this.log(`0x0: read back differs, writing it again (${attempt} of 3)`);
			if (attempt === 3) throw new StubError("0x0: the boot ROM flag sector reads back wrong after 3 writes");
		}
		if ((await this.verify("progmem", want, 0)).length) throw new StubError("verify after write: the boot ROM flag sector differs");
		this.log(`boot ROM flag at 0 now names 0x${u32le(want, 4).toString(16)}`);
		return true;
	}

	// ---- the LED on top of the radio, and leaving the loader

	// Tick rate of timer 2 (it counts down), measured against this computer's clock
	// Each sample's time is taken as its request goes out: the reply waits up to the cable's latency timer (16 ms on an
	// FTDI) on its way back, and timing to the second reply read an 84 MHz clock as about 80 MHz over 0.3 s
	async timerHz(span = 400) {
		const t0 = performance.now();
		const v0 = u32le(await this.peek(TIMER2_VALUE, 4), 0);
		await sleep(span);
		const t1 = performance.now();
		const v1 = u32le(await this.peek(TIMER2_VALUE, 4), 0);
		return (((v0 - v1) >>> 0) / (t1 - t0)) * 1000;
	}

	// Status blink: slow while waiting (500 ms phases), fast while data moves (125 ms). Both LEDs full on make yellow.
	async setupLed(red, green) {
		let hz = await this.timerHz();
		if (!(hz > 1e6 && hz < 4e8)) hz = 24e6;
		this.ledPerMs = Math.round(hz / 1000);
		await this.request(0x08, concat(new Uint8Array([red & 0xFF, green & 0xFF, 3]), be32(Math.round(hz * 0.5)),
			be32(Math.round(hz * 0.125)), be32(this.ledPerMs)));
	}

	// [[red, green, ms]] played by the radio itself; the status blink resumes after unless repeat or hold
	async ledSequence(steps, { repeat = false, hold = false } = {}) {
		const payload = [repeat | (hold << 1), steps.length];
		for (const [r, g, ms] of steps) payload.push((ms >> 8) & 0xFF, ms & 0xFF, r, g);
		await this.request(0x0A, Uint8Array.from(payload));
	}

	// Soft-reset the SoC: XIP quad off and the reset divider (the soft reset keeps it, and the ROM can't read flash at
	// RadioFoundry's), then SYS_SOFT_RSTN = 0. The boot ROM runs again and starts the firmware: a power cycle without the cycle.
	// The watchdog goes off first: RadioFoundry leaves it running while the stub feeds it, a soft reset may keep it, and the
	// bootloader never feeds it. RadioFoundry starts it again. The restart-cause mark goes first, so RadioFoundry's next start reports a
	// software restart, not the watchdog
	async resetChip() {
		await this.poke(CRASH_SOFT_MARK, le32(CRASH_BOOT_SOFT));
		await this.poke(WDT_LOCK, le32(WDT_KEY));
		await this.poke(WDT_EN, le32(0));
		await this.poke(WDT_LOCK, le32(0));
		await this.poke(QUAD_ENABLE, le32(0));
		await this.poke(LCSFC_BAUDR, le32(4));
		await this.sendNoReply(0x03, concat(be32(SYS_SOFT_RSTN), le32(0)));
	}
}

// The sector's 4096 bytes if they match the radio's CRC-32, else null
function unpack(crc, method, data) {
	let sec;
	try {
		sec = method === 2 ? new Uint8Array(SECTOR).fill(0xFF) : method === 1 ? decodeBlock(data, SECTOR) : data;
	} catch (e) {
		return null;
	}
	return sec.length === SECTOR && crc32(sec) === crc ? sec : null;
}

return {Stub,univForBoard};
})();
rfModules.zip=(()=>{
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// A small zip writer and reader for backup bundles: stored or deflated entries (the browser's CompressionStream),
// no zip64, so a bundle stays under 4 GB (a full backup is about 17 MB before compression).

const { concat, crc32 }=rfModules["bytes"];

const enc = new TextEncoder();

async function streamBytes(bytes, transform) {
	const s = new Blob([bytes]).stream().pipeThrough(transform);
	return new Uint8Array(await new Response(s).arrayBuffer());
}

const deflate = (b) => streamBytes(b, new CompressionStream("deflate-raw"));
const inflate = (b) => streamBytes(b, new DecompressionStream("deflate-raw"));

function dosTime(d) {
	return {
		time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
		date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
	};
}

function header(fields) {
	const size = fields.reduce((a, [n]) => a + n, 0);
	const out = new Uint8Array(size);
	const v = new DataView(out.buffer);
	let o = 0;
	for (const [n, val] of fields) {
		if (n === 2) v.setUint16(o, val, true);
		else if (n === 4) v.setUint32(o, val, true);
		else out.set(val, o);
		o += n;
	}
	return out;
}

// entries: [{name, data: Uint8Array | string}] -> Uint8Array
async function zip(entries, when = new Date()) {
	const { time, date } = dosTime(when);
	const local = [], central = [];
	let offset = 0;
	for (const e of entries) {
		const data = typeof e.data === "string" ? enc.encode(e.data) : e.data;
		const name = enc.encode(e.name);
		const crc = crc32(data);
		let body = data, method = 0;
		if (typeof CompressionStream !== "undefined" && data.length > 256) {
			const d = await deflate(data);
			if (d.length < data.length) { body = d; method = 8; }
		}
		const lh = header([[4, 0x04034B50], [2, 20], [2, 0x0800], [2, method], [2, time], [2, date], [4, crc],
			[4, body.length], [4, data.length], [2, name.length], [2, 0], [name.length, name]]);
		local.push(lh, body);
		central.push(header([[4, 0x02014B50], [2, 20], [2, 20], [2, 0x0800], [2, method], [2, time], [2, date], [4, crc],
			[4, body.length], [4, data.length], [2, name.length], [2, 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, offset],
			[name.length, name]]));
		offset += lh.length + body.length;
	}
	const cd = concat(...central);
	const eocd = header([[4, 0x06054B50], [2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, cd.length], [4, offset], [2, 0]]);
	return concat(...local, cd, eocd);
}

// Uint8Array -> Map(name -> Uint8Array); checks every CRC
async function unzip(bytes) {
	const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let e = bytes.length - 22;
	while (e >= 0 && v.getUint32(e, true) !== 0x06054B50) e--;
	if (e < 0) throw new Error("not a zip file");
	const count = v.getUint16(e + 10, true);
	let p = v.getUint32(e + 16, true);
	const out = new Map();
	const dec = new TextDecoder();
	for (let i = 0; i < count; i++) {
		if (v.getUint32(p, true) !== 0x02014B50) throw new Error("damaged zip directory");
		const method = v.getUint16(p + 10, true), crc = v.getUint32(p + 16, true), csize = v.getUint32(p + 20, true);
		const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
		const lho = v.getUint32(p + 42, true);
		const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
		const dataAt = lho + 30 + v.getUint16(lho + 26, true) + v.getUint16(lho + 28, true);
		const body = bytes.subarray(dataAt, dataAt + csize);
		let data;
		if (method === 0) data = body.slice();
		else if (method === 8) data = await inflate(body);
		else throw new Error(`${name}: unsupported compression ${method}`);
		if (crc32(data) !== crc) throw new Error(`${name}: CRC mismatch, the file is damaged`);
		out.set(name, data);
		p += 46 + nlen + xlen + clen;
	}
	return out;
}

return {zip};
})();
