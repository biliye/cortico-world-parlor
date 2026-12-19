// node_modules/.pnpm/qrcode-generator@2.0.4/node_modules/qrcode-generator/dist/qrcode.mjs
var e = function(e, t) {
	let r = e, a = n[t], p = null, m = 0, h = null, g = [], v = {}, y = function(e, t) {
		m = r * 4 + 17, p = function(e) {
			let t = Array(e);
			for (let n = 0; n < e; n += 1) {
				t[n] = Array(e);
				for (let r = 0; r < e; r += 1) t[n][r] = null;
			}
			return t;
		}(m), b(0, 0), b(m - 7, 0), b(0, m - 7), C(), S(), T(e, t), r >= 7 && w(e), h ??= O(r, a, g), E(h, t);
	}, b = function(e, t) {
		for (let n = -1; n <= 7; n += 1) if (!(e + n <= -1 || m <= e + n)) for (let r = -1; r <= 7; r += 1) t + r <= -1 || m <= t + r || (0 <= n && n <= 6 && (r == 0 || r == 6) || 0 <= r && r <= 6 && (n == 0 || n == 6) || 2 <= n && n <= 4 && 2 <= r && r <= 4 ? p[e + n][t + r] = !0 : p[e + n][t + r] = !1);
	}, x = function() {
		let e = 0, t = 0;
		for (let n = 0; n < 8; n += 1) {
			y(!0, n);
			let r = i.getLostPoint(v);
			(n == 0 || e > r) && (e = r, t = n);
		}
		return t;
	}, S = function() {
		for (let e = 8; e < m - 8; e += 1) p[e][6] ?? (p[e][6] = e % 2 == 0);
		for (let e = 8; e < m - 8; e += 1) p[6][e] ?? (p[6][e] = e % 2 == 0);
	}, C = function() {
		let e = i.getPatternPosition(r);
		for (let t = 0; t < e.length; t += 1) for (let n = 0; n < e.length; n += 1) {
			let r = e[t], i = e[n];
			if (p[r][i] == null) for (let e = -2; e <= 2; e += 1) for (let t = -2; t <= 2; t += 1) e == -2 || e == 2 || t == -2 || t == 2 || e == 0 && t == 0 ? p[r + e][i + t] = !0 : p[r + e][i + t] = !1;
		}
	}, w = function(e) {
		let t = i.getBCHTypeNumber(r);
		for (let n = 0; n < 18; n += 1) {
			let r = !e && (t >> n & 1) == 1;
			p[Math.floor(n / 3)][n % 3 + m - 8 - 3] = r;
		}
		for (let n = 0; n < 18; n += 1) {
			let r = !e && (t >> n & 1) == 1;
			p[n % 3 + m - 8 - 3][Math.floor(n / 3)] = r;
		}
	}, T = function(e, t) {
		let n = a << 3 | t, r = i.getBCHTypeInfo(n);
		for (let t = 0; t < 15; t += 1) {
			let n = !e && (r >> t & 1) == 1;
			t < 6 ? p[t][8] = n : t < 8 ? p[t + 1][8] = n : p[m - 15 + t][8] = n;
		}
		for (let t = 0; t < 15; t += 1) {
			let n = !e && (r >> t & 1) == 1;
			t < 8 ? p[8][m - t - 1] = n : t < 9 ? p[8][15 - t - 1 + 1] = n : p[8][15 - t - 1] = n;
		}
		p[m - 8][8] = !e;
	}, E = function(e, t) {
		let n = -1, r = m - 1, a = 7, o = 0, s = i.getMaskFunction(t);
		for (let t = m - 1; t > 0; t -= 2) for (t == 6 && --t;;) {
			for (let n = 0; n < 2; n += 1) if (p[r][t - n] == null) {
				let i = !1;
				o < e.length && (i = (e[o] >>> a & 1) == 1), s(r, t - n) && (i = !i), p[r][t - n] = i, --a, a == -1 && (o += 1, a = 7);
			}
			if (r += n, r < 0 || m <= r) {
				r -= n, n = -n;
				break;
			}
		}
	}, D = function(e, t) {
		let n = 0, r = 0, a = 0, s = Array(t.length), c = Array(t.length);
		for (let l = 0; l < t.length; l += 1) {
			let u = t[l].dataCount, d = t[l].totalCount - u;
			r = Math.max(r, u), a = Math.max(a, d), s[l] = Array(u);
			for (let t = 0; t < s[l].length; t += 1) s[l][t] = 255 & e.getBuffer()[t + n];
			n += u;
			let f = i.getErrorCorrectPolynomial(d), p = o(s[l], f.getLength() - 1).mod(f);
			c[l] = Array(f.getLength() - 1);
			for (let e = 0; e < c[l].length; e += 1) {
				let t = e + p.getLength() - c[l].length;
				c[l][e] = t >= 0 ? p.getAt(t) : 0;
			}
		}
		let l = 0;
		for (let e = 0; e < t.length; e += 1) l += t[e].totalCount;
		let u = Array(l), d = 0;
		for (let e = 0; e < r; e += 1) for (let n = 0; n < t.length; n += 1) e < s[n].length && (u[d] = s[n][e], d += 1);
		for (let e = 0; e < a; e += 1) for (let n = 0; n < t.length; n += 1) e < c[n].length && (u[d] = c[n][e], d += 1);
		return u;
	}, O = function(e, t, n) {
		let r = s.getRSBlocks(e, t), a = c();
		for (let t = 0; t < n.length; t += 1) {
			let r = n[t];
			a.put(r.getMode(), 4), a.put(r.getLength(), i.getLengthInBits(r.getMode(), e)), r.write(a);
		}
		let o = 0;
		for (let e = 0; e < r.length; e += 1) o += r[e].dataCount;
		if (a.getLengthInBits() > o * 8) throw "code length overflow. (" + a.getLengthInBits() + ">" + o * 8 + ")";
		for (a.getLengthInBits() + 4 <= o * 8 && a.put(0, 4); a.getLengthInBits() % 8 != 0;) a.putBit(!1);
		for (; !(a.getLengthInBits() >= o * 8 || (a.put(236, 8), a.getLengthInBits() >= o * 8));) a.put(17, 8);
		return D(a, r);
	};
	v.addData = function(e, t) {
		t ||= "Byte";
		let n = null;
		switch (t) {
			case "Numeric":
				n = l(e);
				break;
			case "Alphanumeric":
				n = u(e);
				break;
			case "Byte":
				n = d(e);
				break;
			case "Kanji":
				n = f(e);
				break;
			default: throw "mode:" + t;
		}
		g.push(n), h = null;
	}, v.isDark = function(e, t) {
		if (e < 0 || m <= e || t < 0 || m <= t) throw e + "," + t;
		return p[e][t];
	}, v.getModuleCount = function() {
		return m;
	}, v.make = function() {
		if (r < 1) {
			let e = 1;
			for (; e < 40; e++) {
				let t = s.getRSBlocks(e, a), n = c();
				for (let t = 0; t < g.length; t++) {
					let r = g[t];
					n.put(r.getMode(), 4), n.put(r.getLength(), i.getLengthInBits(r.getMode(), e)), r.write(n);
				}
				let r = 0;
				for (let e = 0; e < t.length; e++) r += t[e].dataCount;
				if (n.getLengthInBits() <= r * 8) break;
			}
			r = e;
		}
		y(!1, x());
	}, v.createTableTag = function(e, t) {
		e ||= 2, t = t === void 0 ? e * 4 : t;
		let n = "";
		n += "<table style=\"", n += " border-width: 0px; border-style: none;", n += " border-collapse: collapse;", n += " padding: 0px; margin: " + t + "px;", n += "\">", n += "<tbody>";
		for (let t = 0; t < v.getModuleCount(); t += 1) {
			n += "<tr>";
			for (let r = 0; r < v.getModuleCount(); r += 1) n += "<td style=\"", n += " border-width: 0px; border-style: none;", n += " border-collapse: collapse;", n += " padding: 0px; margin: 0px;", n += " width: " + e + "px;", n += " height: " + e + "px;", n += " background-color: ", n += v.isDark(t, r) ? "#000000" : "#ffffff", n += ";", n += "\"/>";
			n += "</tr>";
		}
		return n += "</tbody>", n += "</table>", n;
	}, v.createSvgTag = function(e, t, n, r) {
		let i = {};
		typeof arguments[0] == "object" && (i = arguments[0], e = i.cellSize, t = i.margin, n = i.alt, r = i.title), e ||= 2, t = t === void 0 ? e * 4 : t, n = typeof n == "string" ? { text: n } : n || {}, n.text = n.text || null, n.id = n.text ? n.id || "qrcode-description" : null, r = typeof r == "string" ? { text: r } : r || {}, r.text = r.text || null, r.id = r.text ? r.id || "qrcode-title" : null;
		let a = v.getModuleCount() * e + t * 2, o, s, c, l, u = "", d;
		for (d = "l" + e + ",0 0," + e + " -" + e + ",0 0,-" + e + "z ", u += "<svg version=\"1.1\" xmlns=\"http://www.w3.org/2000/svg\"", u += i.scalable ? "" : " width=\"" + a + "px\" height=\"" + a + "px\"", u += " viewBox=\"0 0 " + a + " " + a + "\" ", u += " preserveAspectRatio=\"xMinYMin meet\"", u += r.text || n.text ? " role=\"img\" aria-labelledby=\"" + k([r.id, n.id].join(" ").trim()) + "\"" : "", u += ">", u += r.text ? "<title id=\"" + k(r.id) + "\">" + k(r.text) + "</title>" : "", u += n.text ? "<description id=\"" + k(n.id) + "\">" + k(n.text) + "</description>" : "", u += "<rect width=\"100%\" height=\"100%\" fill=\"white\" cx=\"0\" cy=\"0\"/>", u += "<path d=\"", c = 0; c < v.getModuleCount(); c += 1) for (l = c * e + t, o = 0; o < v.getModuleCount(); o += 1) v.isDark(c, o) && (s = o * e + t, u += "M" + s + "," + l + d);
		return u += "\" stroke=\"transparent\" fill=\"black\"/>", u += "</svg>", u;
	}, v.createDataURL = function(e, t) {
		e ||= 2, t = t === void 0 ? e * 4 : t;
		let n = v.getModuleCount() * e + t * 2, r = t, i = n - t;
		return _(n, n, function(t, n) {
			if (r <= t && t < i && r <= n && n < i) {
				let i = Math.floor((t - r) / e), a = Math.floor((n - r) / e);
				return +!v.isDark(a, i);
			}
			return 1;
		});
	}, v.createImgTag = function(e, t, n) {
		e ||= 2, t = t === void 0 ? e * 4 : t;
		let r = v.getModuleCount() * e + t * 2, i = "";
		return i += "<img", i += " src=\"", i += v.createDataURL(e, t), i += "\"", i += " width=\"", i += r, i += "\"", i += " height=\"", i += r, i += "\"", n && (i += " alt=\"", i += k(n), i += "\""), i += "/>", i;
	};
	let k = function(e) {
		let t = "";
		for (let n = 0; n < e.length; n += 1) {
			let r = e.charAt(n);
			switch (r) {
				case "<":
					t += "&lt;";
					break;
				case ">":
					t += "&gt;";
					break;
				case "&":
					t += "&amp;";
					break;
				case "\"":
					t += "&quot;";
					break;
				default: t += r;
			}
		}
		return t;
	}, A = function(e) {
		e = e === void 0 ? 2 : e;
		let t = v.getModuleCount() * 1 + e * 2, n = e, r = t - e, i, a, o, s, c, l = {
			"██": "█",
			"█ ": "▀",
			" █": "▄",
			"  ": " "
		}, u = {
			"██": "▀",
			"█ ": "▀",
			" █": " ",
			"  ": " "
		}, d = "";
		for (i = 0; i < t; i += 2) {
			for (o = Math.floor((i - n) / 1), s = Math.floor((i + 1 - n) / 1), a = 0; a < t; a += 1) c = "█", n <= a && a < r && n <= i && i < r && v.isDark(o, Math.floor((a - n) / 1)) && (c = " "), n <= a && a < r && n <= i + 1 && i + 1 < r && v.isDark(s, Math.floor((a - n) / 1)) ? c += " " : c += "█", d += e < 1 && i + 1 >= r ? u[c] : l[c];
			d += "\n";
		}
		return t % 2 && e > 0 ? d.substring(0, d.length - t - 1) + Array(t + 1).join("▀") : d.substring(0, d.length - 1);
	};
	return v.createASCII = function(e, t) {
		if (e ||= 1, e < 2) return A(t);
		--e, t = t === void 0 ? e * 2 : t;
		let n = v.getModuleCount() * e + t * 2, r = t, i = n - t, a, o, s, c, l = Array(e + 1).join("██"), u = Array(e + 1).join("  "), d = "", f = "";
		for (a = 0; a < n; a += 1) {
			for (s = Math.floor((a - r) / e), f = "", o = 0; o < n; o += 1) c = 1, r <= o && o < i && r <= a && a < i && v.isDark(s, Math.floor((o - r) / e)) && (c = 0), f += c ? l : u;
			for (s = 0; s < e; s += 1) d += f + "\n";
		}
		return d.substring(0, d.length - 1);
	}, v.renderTo2dContext = function(e, t) {
		t ||= 2;
		let n = v.getModuleCount();
		for (let r = 0; r < n; r++) for (let i = 0; i < n; i++) e.fillStyle = v.isDark(r, i) ? "black" : "white", e.fillRect(i * t, r * t, t, t);
	}, v;
};
e.stringToBytes = function(e) {
	let t = [];
	for (let n = 0; n < e.length; n += 1) {
		let r = e.charCodeAt(n);
		t.push(r & 255);
	}
	return t;
}, e.createStringToBytes = function(e, t) {
	let n = function() {
		let n = h(e), r = function() {
			let e = n.read();
			if (e == -1) throw "eof";
			return e;
		}, i = 0, a = {};
		for (;;) {
			let e = n.read();
			if (e == -1) break;
			let t = r(), o = r(), s = r(), c = String.fromCharCode(e << 8 | t);
			a[c] = o << 8 | s, i += 1;
		}
		if (i != t) throw i + " != " + t;
		return a;
	}();
	return function(e) {
		let t = [];
		for (let r = 0; r < e.length; r += 1) {
			let i = e.charCodeAt(r);
			if (i < 128) t.push(i);
			else {
				let i = n[e.charAt(r)];
				typeof i == "number" ? (i & 255) == i ? t.push(i) : (t.push(i >>> 8), t.push(i & 255)) : t.push(63);
			}
		}
		return t;
	};
};
var t = {
	MODE_NUMBER: 1,
	MODE_ALPHA_NUM: 2,
	MODE_8BIT_BYTE: 4,
	MODE_KANJI: 8
}, n = {
	L: 1,
	M: 0,
	Q: 3,
	H: 2
}, r = {
	PATTERN000: 0,
	PATTERN001: 1,
	PATTERN010: 2,
	PATTERN011: 3,
	PATTERN100: 4,
	PATTERN101: 5,
	PATTERN110: 6,
	PATTERN111: 7
}, i = function() {
	let e = [
		[],
		[6, 18],
		[6, 22],
		[6, 26],
		[6, 30],
		[6, 34],
		[
			6,
			22,
			38
		],
		[
			6,
			24,
			42
		],
		[
			6,
			26,
			46
		],
		[
			6,
			28,
			50
		],
		[
			6,
			30,
			54
		],
		[
			6,
			32,
			58
		],
		[
			6,
			34,
			62
		],
		[
			6,
			26,
			46,
			66
		],
		[
			6,
			26,
			48,
			70
		],
		[
			6,
			26,
			50,
			74
		],
		[
			6,
			30,
			54,
			78
		],
		[
			6,
			30,
			56,
			82
		],
		[
			6,
			30,
			58,
			86
		],
		[
			6,
			34,
			62,
			90
		],
		[
			6,
			28,
			50,
			72,
			94
		],
		[
			6,
			26,
			50,
			74,
			98
		],
		[
			6,
			30,
			54,
			78,
			102
		],
		[
			6,
			28,
			54,
			80,
			106
		],
		[
			6,
			32,
			58,
			84,
			110
		],
		[
			6,
			30,
			58,
			86,
			114
		],
		[
			6,
			34,
			62,
			90,
			118
		],
		[
			6,
			26,
			50,
			74,
			98,
			122
		],
		[
			6,
			30,
			54,
			78,
			102,
			126
		],
		[
			6,
			26,
			52,
			78,
			104,
			130
		],
		[
			6,
			30,
			56,
			82,
			108,
			134
		],
		[
			6,
			34,
			60,
			86,
			112,
			138
		],
		[
			6,
			30,
			58,
			86,
			114,
			142
		],
		[
			6,
			34,
			62,
			90,
			118,
			146
		],
		[
			6,
			30,
			54,
			78,
			102,
			126,
			150
		],
		[
			6,
			24,
			50,
			76,
			102,
			128,
			154
		],
		[
			6,
			28,
			54,
			80,
			106,
			132,
			158
		],
		[
			6,
			32,
			58,
			84,
			110,
			136,
			162
		],
		[
			6,
			26,
			54,
			82,
			110,
			138,
			166
		],
		[
			6,
			30,
			58,
			86,
			114,
			142,
			170
		]
	], n = 1335, i = 7973, s = {}, c = function(e) {
		let t = 0;
		for (; e != 0;) t += 1, e >>>= 1;
		return t;
	};
	return s.getBCHTypeInfo = function(e) {
		let t = e << 10;
		for (; c(t) - c(n) >= 0;) t ^= n << c(t) - c(n);
		return (e << 10 | t) ^ 21522;
	}, s.getBCHTypeNumber = function(e) {
		let t = e << 12;
		for (; c(t) - c(i) >= 0;) t ^= i << c(t) - c(i);
		return e << 12 | t;
	}, s.getPatternPosition = function(t) {
		return e[t - 1];
	}, s.getMaskFunction = function(e) {
		switch (e) {
			case r.PATTERN000: return function(e, t) {
				return (e + t) % 2 == 0;
			};
			case r.PATTERN001: return function(e, t) {
				return e % 2 == 0;
			};
			case r.PATTERN010: return function(e, t) {
				return t % 3 == 0;
			};
			case r.PATTERN011: return function(e, t) {
				return (e + t) % 3 == 0;
			};
			case r.PATTERN100: return function(e, t) {
				return (Math.floor(e / 2) + Math.floor(t / 3)) % 2 == 0;
			};
			case r.PATTERN101: return function(e, t) {
				return e * t % 2 + e * t % 3 == 0;
			};
			case r.PATTERN110: return function(e, t) {
				return (e * t % 2 + e * t % 3) % 2 == 0;
			};
			case r.PATTERN111: return function(e, t) {
				return (e * t % 3 + (e + t) % 2) % 2 == 0;
			};
			default: throw "bad maskPattern:" + e;
		}
	}, s.getErrorCorrectPolynomial = function(e) {
		let t = o([1], 0);
		for (let n = 0; n < e; n += 1) t = t.multiply(o([1, a.gexp(n)], 0));
		return t;
	}, s.getLengthInBits = function(e, n) {
		if (1 <= n && n < 10) switch (e) {
			case t.MODE_NUMBER: return 10;
			case t.MODE_ALPHA_NUM: return 9;
			case t.MODE_8BIT_BYTE: return 8;
			case t.MODE_KANJI: return 8;
			default: throw "mode:" + e;
		}
		else if (n < 27) switch (e) {
			case t.MODE_NUMBER: return 12;
			case t.MODE_ALPHA_NUM: return 11;
			case t.MODE_8BIT_BYTE: return 16;
			case t.MODE_KANJI: return 10;
			default: throw "mode:" + e;
		}
		else if (n < 41) switch (e) {
			case t.MODE_NUMBER: return 14;
			case t.MODE_ALPHA_NUM: return 13;
			case t.MODE_8BIT_BYTE: return 16;
			case t.MODE_KANJI: return 12;
			default: throw "mode:" + e;
		}
		else throw "type:" + n;
	}, s.getLostPoint = function(e) {
		let t = e.getModuleCount(), n = 0;
		for (let r = 0; r < t; r += 1) for (let i = 0; i < t; i += 1) {
			let a = 0, o = e.isDark(r, i);
			for (let n = -1; n <= 1; n += 1) if (!(r + n < 0 || t <= r + n)) for (let s = -1; s <= 1; s += 1) i + s < 0 || t <= i + s || (n != 0 || s != 0) && o == e.isDark(r + n, i + s) && (a += 1);
			a > 5 && (n += 3 + a - 5);
		}
		for (let r = 0; r < t - 1; r += 1) for (let i = 0; i < t - 1; i += 1) {
			let t = 0;
			e.isDark(r, i) && (t += 1), e.isDark(r + 1, i) && (t += 1), e.isDark(r, i + 1) && (t += 1), e.isDark(r + 1, i + 1) && (t += 1), (t == 0 || t == 4) && (n += 3);
		}
		for (let r = 0; r < t; r += 1) for (let i = 0; i < t - 6; i += 1) e.isDark(r, i) && !e.isDark(r, i + 1) && e.isDark(r, i + 2) && e.isDark(r, i + 3) && e.isDark(r, i + 4) && !e.isDark(r, i + 5) && e.isDark(r, i + 6) && (n += 40);
		for (let r = 0; r < t; r += 1) for (let i = 0; i < t - 6; i += 1) e.isDark(i, r) && !e.isDark(i + 1, r) && e.isDark(i + 2, r) && e.isDark(i + 3, r) && e.isDark(i + 4, r) && !e.isDark(i + 5, r) && e.isDark(i + 6, r) && (n += 40);
		let r = 0;
		for (let n = 0; n < t; n += 1) for (let i = 0; i < t; i += 1) e.isDark(i, n) && (r += 1);
		let i = Math.abs(100 * r / t / t - 50) / 5;
		return n += i * 10, n;
	}, s;
}(), a = function() {
	let e = Array(256), t = Array(256);
	for (let t = 0; t < 8; t += 1) e[t] = 1 << t;
	for (let t = 8; t < 256; t += 1) e[t] = e[t - 4] ^ e[t - 5] ^ e[t - 6] ^ e[t - 8];
	for (let n = 0; n < 255; n += 1) t[e[n]] = n;
	let n = {};
	return n.glog = function(e) {
		if (e < 1) throw "glog(" + e + ")";
		return t[e];
	}, n.gexp = function(t) {
		for (; t < 0;) t += 255;
		for (; t >= 256;) t -= 255;
		return e[t];
	}, n;
}(), o = function(e, t) {
	if (e.length === void 0) throw e.length + "/" + t;
	let n = function() {
		let n = 0;
		for (; n < e.length && e[n] == 0;) n += 1;
		let r = Array(e.length - n + t);
		for (let t = 0; t < e.length - n; t += 1) r[t] = e[t + n];
		return r;
	}(), r = {};
	return r.getAt = function(e) {
		return n[e];
	}, r.getLength = function() {
		return n.length;
	}, r.multiply = function(e) {
		let t = Array(r.getLength() + e.getLength() - 1);
		for (let n = 0; n < r.getLength(); n += 1) for (let i = 0; i < e.getLength(); i += 1) t[n + i] ^= a.gexp(a.glog(r.getAt(n)) + a.glog(e.getAt(i)));
		return o(t, 0);
	}, r.mod = function(e) {
		if (r.getLength() - e.getLength() < 0) return r;
		let t = a.glog(r.getAt(0)) - a.glog(e.getAt(0)), n = Array(r.getLength());
		for (let e = 0; e < r.getLength(); e += 1) n[e] = r.getAt(e);
		for (let r = 0; r < e.getLength(); r += 1) n[r] ^= a.gexp(a.glog(e.getAt(r)) + t);
		return o(n, 0).mod(e);
	}, r;
}, s = function() {
	let e = [
		[
			1,
			26,
			19
		],
		[
			1,
			26,
			16
		],
		[
			1,
			26,
			13
		],
		[
			1,
			26,
			9
		],
		[
			1,
			44,
			34
		],
		[
			1,
			44,
			28
		],
		[
			1,
			44,
			22
		],
		[
			1,
			44,
			16
		],
		[
			1,
			70,
			55
		],
		[
			1,
			70,
			44
		],
		[
			2,
			35,
			17
		],
		[
			2,
			35,
			13
		],
		[
			1,
			100,
			80
		],
		[
			2,
			50,
			32
		],
		[
			2,
			50,
			24
		],
		[
			4,
			25,
			9
		],
		[
			1,
			134,
			108
		],
		[
			2,
			67,
			43
		],
		[
			2,
			33,
			15,
			2,
			34,
			16
		],
		[
			2,
			33,
			11,
			2,
			34,
			12
		],
		[
			2,
			86,
			68
		],
		[
			4,
			43,
			27
		],
		[
			4,
			43,
			19
		],
		[
			4,
			43,
			15
		],
		[
			2,
			98,
			78
		],
		[
			4,
			49,
			31
		],
		[
			2,
			32,
			14,
			4,
			33,
			15
		],
		[
			4,
			39,
			13,
			1,
			40,
			14
		],
		[
			2,
			121,
			97
		],
		[
			2,
			60,
			38,
			2,
			61,
			39
		],
		[
			4,
			40,
			18,
			2,
			41,
			19
		],
		[
			4,
			40,
			14,
			2,
			41,
			15
		],
		[
			2,
			146,
			116
		],
		[
			3,
			58,
			36,
			2,
			59,
			37
		],
		[
			4,
			36,
			16,
			4,
			37,
			17
		],
		[
			4,
			36,
			12,
			4,
			37,
			13
		],
		[
			2,
			86,
			68,
			2,
			87,
			69
		],
		[
			4,
			69,
			43,
			1,
			70,
			44
		],
		[
			6,
			43,
			19,
			2,
			44,
			20
		],
		[
			6,
			43,
			15,
			2,
			44,
			16
		],
		[
			4,
			101,
			81
		],
		[
			1,
			80,
			50,
			4,
			81,
			51
		],
		[
			4,
			50,
			22,
			4,
			51,
			23
		],
		[
			3,
			36,
			12,
			8,
			37,
			13
		],
		[
			2,
			116,
			92,
			2,
			117,
			93
		],
		[
			6,
			58,
			36,
			2,
			59,
			37
		],
		[
			4,
			46,
			20,
			6,
			47,
			21
		],
		[
			7,
			42,
			14,
			4,
			43,
			15
		],
		[
			4,
			133,
			107
		],
		[
			8,
			59,
			37,
			1,
			60,
			38
		],
		[
			8,
			44,
			20,
			4,
			45,
			21
		],
		[
			12,
			33,
			11,
			4,
			34,
			12
		],
		[
			3,
			145,
			115,
			1,
			146,
			116
		],
		[
			4,
			64,
			40,
			5,
			65,
			41
		],
		[
			11,
			36,
			16,
			5,
			37,
			17
		],
		[
			11,
			36,
			12,
			5,
			37,
			13
		],
		[
			5,
			109,
			87,
			1,
			110,
			88
		],
		[
			5,
			65,
			41,
			5,
			66,
			42
		],
		[
			5,
			54,
			24,
			7,
			55,
			25
		],
		[
			11,
			36,
			12,
			7,
			37,
			13
		],
		[
			5,
			122,
			98,
			1,
			123,
			99
		],
		[
			7,
			73,
			45,
			3,
			74,
			46
		],
		[
			15,
			43,
			19,
			2,
			44,
			20
		],
		[
			3,
			45,
			15,
			13,
			46,
			16
		],
		[
			1,
			135,
			107,
			5,
			136,
			108
		],
		[
			10,
			74,
			46,
			1,
			75,
			47
		],
		[
			1,
			50,
			22,
			15,
			51,
			23
		],
		[
			2,
			42,
			14,
			17,
			43,
			15
		],
		[
			5,
			150,
			120,
			1,
			151,
			121
		],
		[
			9,
			69,
			43,
			4,
			70,
			44
		],
		[
			17,
			50,
			22,
			1,
			51,
			23
		],
		[
			2,
			42,
			14,
			19,
			43,
			15
		],
		[
			3,
			141,
			113,
			4,
			142,
			114
		],
		[
			3,
			70,
			44,
			11,
			71,
			45
		],
		[
			17,
			47,
			21,
			4,
			48,
			22
		],
		[
			9,
			39,
			13,
			16,
			40,
			14
		],
		[
			3,
			135,
			107,
			5,
			136,
			108
		],
		[
			3,
			67,
			41,
			13,
			68,
			42
		],
		[
			15,
			54,
			24,
			5,
			55,
			25
		],
		[
			15,
			43,
			15,
			10,
			44,
			16
		],
		[
			4,
			144,
			116,
			4,
			145,
			117
		],
		[
			17,
			68,
			42
		],
		[
			17,
			50,
			22,
			6,
			51,
			23
		],
		[
			19,
			46,
			16,
			6,
			47,
			17
		],
		[
			2,
			139,
			111,
			7,
			140,
			112
		],
		[
			17,
			74,
			46
		],
		[
			7,
			54,
			24,
			16,
			55,
			25
		],
		[
			34,
			37,
			13
		],
		[
			4,
			151,
			121,
			5,
			152,
			122
		],
		[
			4,
			75,
			47,
			14,
			76,
			48
		],
		[
			11,
			54,
			24,
			14,
			55,
			25
		],
		[
			16,
			45,
			15,
			14,
			46,
			16
		],
		[
			6,
			147,
			117,
			4,
			148,
			118
		],
		[
			6,
			73,
			45,
			14,
			74,
			46
		],
		[
			11,
			54,
			24,
			16,
			55,
			25
		],
		[
			30,
			46,
			16,
			2,
			47,
			17
		],
		[
			8,
			132,
			106,
			4,
			133,
			107
		],
		[
			8,
			75,
			47,
			13,
			76,
			48
		],
		[
			7,
			54,
			24,
			22,
			55,
			25
		],
		[
			22,
			45,
			15,
			13,
			46,
			16
		],
		[
			10,
			142,
			114,
			2,
			143,
			115
		],
		[
			19,
			74,
			46,
			4,
			75,
			47
		],
		[
			28,
			50,
			22,
			6,
			51,
			23
		],
		[
			33,
			46,
			16,
			4,
			47,
			17
		],
		[
			8,
			152,
			122,
			4,
			153,
			123
		],
		[
			22,
			73,
			45,
			3,
			74,
			46
		],
		[
			8,
			53,
			23,
			26,
			54,
			24
		],
		[
			12,
			45,
			15,
			28,
			46,
			16
		],
		[
			3,
			147,
			117,
			10,
			148,
			118
		],
		[
			3,
			73,
			45,
			23,
			74,
			46
		],
		[
			4,
			54,
			24,
			31,
			55,
			25
		],
		[
			11,
			45,
			15,
			31,
			46,
			16
		],
		[
			7,
			146,
			116,
			7,
			147,
			117
		],
		[
			21,
			73,
			45,
			7,
			74,
			46
		],
		[
			1,
			53,
			23,
			37,
			54,
			24
		],
		[
			19,
			45,
			15,
			26,
			46,
			16
		],
		[
			5,
			145,
			115,
			10,
			146,
			116
		],
		[
			19,
			75,
			47,
			10,
			76,
			48
		],
		[
			15,
			54,
			24,
			25,
			55,
			25
		],
		[
			23,
			45,
			15,
			25,
			46,
			16
		],
		[
			13,
			145,
			115,
			3,
			146,
			116
		],
		[
			2,
			74,
			46,
			29,
			75,
			47
		],
		[
			42,
			54,
			24,
			1,
			55,
			25
		],
		[
			23,
			45,
			15,
			28,
			46,
			16
		],
		[
			17,
			145,
			115
		],
		[
			10,
			74,
			46,
			23,
			75,
			47
		],
		[
			10,
			54,
			24,
			35,
			55,
			25
		],
		[
			19,
			45,
			15,
			35,
			46,
			16
		],
		[
			17,
			145,
			115,
			1,
			146,
			116
		],
		[
			14,
			74,
			46,
			21,
			75,
			47
		],
		[
			29,
			54,
			24,
			19,
			55,
			25
		],
		[
			11,
			45,
			15,
			46,
			46,
			16
		],
		[
			13,
			145,
			115,
			6,
			146,
			116
		],
		[
			14,
			74,
			46,
			23,
			75,
			47
		],
		[
			44,
			54,
			24,
			7,
			55,
			25
		],
		[
			59,
			46,
			16,
			1,
			47,
			17
		],
		[
			12,
			151,
			121,
			7,
			152,
			122
		],
		[
			12,
			75,
			47,
			26,
			76,
			48
		],
		[
			39,
			54,
			24,
			14,
			55,
			25
		],
		[
			22,
			45,
			15,
			41,
			46,
			16
		],
		[
			6,
			151,
			121,
			14,
			152,
			122
		],
		[
			6,
			75,
			47,
			34,
			76,
			48
		],
		[
			46,
			54,
			24,
			10,
			55,
			25
		],
		[
			2,
			45,
			15,
			64,
			46,
			16
		],
		[
			17,
			152,
			122,
			4,
			153,
			123
		],
		[
			29,
			74,
			46,
			14,
			75,
			47
		],
		[
			49,
			54,
			24,
			10,
			55,
			25
		],
		[
			24,
			45,
			15,
			46,
			46,
			16
		],
		[
			4,
			152,
			122,
			18,
			153,
			123
		],
		[
			13,
			74,
			46,
			32,
			75,
			47
		],
		[
			48,
			54,
			24,
			14,
			55,
			25
		],
		[
			42,
			45,
			15,
			32,
			46,
			16
		],
		[
			20,
			147,
			117,
			4,
			148,
			118
		],
		[
			40,
			75,
			47,
			7,
			76,
			48
		],
		[
			43,
			54,
			24,
			22,
			55,
			25
		],
		[
			10,
			45,
			15,
			67,
			46,
			16
		],
		[
			19,
			148,
			118,
			6,
			149,
			119
		],
		[
			18,
			75,
			47,
			31,
			76,
			48
		],
		[
			34,
			54,
			24,
			34,
			55,
			25
		],
		[
			20,
			45,
			15,
			61,
			46,
			16
		]
	], t = function(e, t) {
		let n = {};
		return n.totalCount = e, n.dataCount = t, n;
	}, r = {}, i = function(t, r) {
		switch (r) {
			case n.L: return e[(t - 1) * 4 + 0];
			case n.M: return e[(t - 1) * 4 + 1];
			case n.Q: return e[(t - 1) * 4 + 2];
			case n.H: return e[(t - 1) * 4 + 3];
			default: return;
		}
	};
	return r.getRSBlocks = function(e, n) {
		let r = i(e, n);
		if (r === void 0) throw "bad rs block @ typeNumber:" + e + "/errorCorrectionLevel:" + n;
		let a = r.length / 3, o = [];
		for (let e = 0; e < a; e += 1) {
			let n = r[e * 3 + 0], i = r[e * 3 + 1], a = r[e * 3 + 2];
			for (let e = 0; e < n; e += 1) o.push(t(i, a));
		}
		return o;
	}, r;
}(), c = function() {
	let e = [], t = 0, n = {};
	return n.getBuffer = function() {
		return e;
	}, n.getAt = function(t) {
		let n = Math.floor(t / 8);
		return (e[n] >>> 7 - t % 8 & 1) == 1;
	}, n.put = function(e, t) {
		for (let r = 0; r < t; r += 1) n.putBit((e >>> t - r - 1 & 1) == 1);
	}, n.getLengthInBits = function() {
		return t;
	}, n.putBit = function(n) {
		let r = Math.floor(t / 8);
		e.length <= r && e.push(0), n && (e[r] |= 128 >>> t % 8), t += 1;
	}, n;
}, l = function(e) {
	let n = t.MODE_NUMBER, r = e, i = {};
	i.getMode = function() {
		return n;
	}, i.getLength = function(e) {
		return r.length;
	}, i.write = function(e) {
		let t = r, n = 0;
		for (; n + 2 < t.length;) e.put(a(t.substring(n, n + 3)), 10), n += 3;
		n < t.length && (t.length - n == 1 ? e.put(a(t.substring(n, n + 1)), 4) : t.length - n == 2 && e.put(a(t.substring(n, n + 2)), 7));
	};
	let a = function(e) {
		let t = 0;
		for (let n = 0; n < e.length; n += 1) t = t * 10 + o(e.charAt(n));
		return t;
	}, o = function(e) {
		if ("0" <= e && e <= "9") return e.charCodeAt(0) - 48;
		throw "illegal char :" + e;
	};
	return i;
}, u = function(e) {
	let n = t.MODE_ALPHA_NUM, r = e, i = {};
	i.getMode = function() {
		return n;
	}, i.getLength = function(e) {
		return r.length;
	}, i.write = function(e) {
		let t = r, n = 0;
		for (; n + 1 < t.length;) e.put(a(t.charAt(n)) * 45 + a(t.charAt(n + 1)), 11), n += 2;
		n < t.length && e.put(a(t.charAt(n)), 6);
	};
	let a = function(e) {
		if ("0" <= e && e <= "9") return e.charCodeAt(0) - 48;
		if ("A" <= e && e <= "Z") return e.charCodeAt(0) - 65 + 10;
		switch (e) {
			case " ": return 36;
			case "$": return 37;
			case "%": return 38;
			case "*": return 39;
			case "+": return 40;
			case "-": return 41;
			case ".": return 42;
			case "/": return 43;
			case ":": return 44;
			default: throw "illegal char :" + e;
		}
	};
	return i;
}, d = function(n) {
	let r = t.MODE_8BIT_BYTE, i = e.stringToBytes(n), a = {};
	return a.getMode = function() {
		return r;
	}, a.getLength = function(e) {
		return i.length;
	}, a.write = function(e) {
		for (let t = 0; t < i.length; t += 1) e.put(i[t], 8);
	}, a;
}, f = function(n) {
	let r = t.MODE_KANJI, i = e.stringToBytes;
	(function(e, t) {
		let n = i(e);
		if (n.length != 2 || (n[0] << 8 | n[1]) != t) throw "sjis not supported.";
	})("友", 38726);
	let a = i(n), o = {};
	return o.getMode = function() {
		return r;
	}, o.getLength = function(e) {
		return ~~(a.length / 2);
	}, o.write = function(e) {
		let t = a, n = 0;
		for (; n + 1 < t.length;) {
			let r = (255 & t[n]) << 8 | 255 & t[n + 1];
			if (33088 <= r && r <= 40956) r -= 33088;
			else if (57408 <= r && r <= 60351) r -= 49472;
			else throw "illegal char at " + (n + 1) + "/" + r;
			r = (r >>> 8 & 255) * 192 + (r & 255), e.put(r, 13), n += 2;
		}
		if (n < t.length) throw "illegal char at " + (n + 1);
	}, o;
}, p = function() {
	let e = [], t = {};
	return t.writeByte = function(t) {
		e.push(t & 255);
	}, t.writeShort = function(e) {
		t.writeByte(e), t.writeByte(e >>> 8);
	}, t.writeBytes = function(e, n, r) {
		n ||= 0, r ||= e.length;
		for (let i = 0; i < r; i += 1) t.writeByte(e[i + n]);
	}, t.writeString = function(e) {
		for (let n = 0; n < e.length; n += 1) t.writeByte(e.charCodeAt(n));
	}, t.toByteArray = function() {
		return e;
	}, t.toString = function() {
		let t = "";
		t += "[";
		for (let n = 0; n < e.length; n += 1) n > 0 && (t += ","), t += e[n];
		return t += "]", t;
	}, t;
}, m = function() {
	let e = 0, t = 0, n = 0, r = "", i = {}, a = function(e) {
		r += String.fromCharCode(o(e & 63));
	}, o = function(e) {
		if (e < 0) throw "n:" + e;
		if (e < 26) return 65 + e;
		if (e < 52) return 97 + (e - 26);
		if (e < 62) return 48 + (e - 52);
		if (e == 62) return 43;
		if (e == 63) return 47;
		throw "n:" + e;
	};
	return i.writeByte = function(r) {
		for (e = e << 8 | r & 255, t += 8, n += 1; t >= 6;) a(e >>> t - 6), t -= 6;
	}, i.flush = function() {
		if (t > 0 && (a(e << 6 - t), e = 0, t = 0), n % 3 != 0) {
			let e = 3 - n % 3;
			for (let t = 0; t < e; t += 1) r += "=";
		}
	}, i.toString = function() {
		return r;
	}, i;
}, h = function(e) {
	let t = e, n = 0, r = 0, i = 0, a = {};
	a.read = function() {
		for (; i < 8;) {
			if (n >= t.length) {
				if (i == 0) return -1;
				throw "unexpected end of file./" + i;
			}
			let e = t.charAt(n);
			if (n += 1, e == "=") return i = 0, -1;
			e.match(/^\s$/) || (r = r << 6 | o(e.charCodeAt(0)), i += 6);
		}
		let e = r >>> i - 8 & 255;
		return i -= 8, e;
	};
	let o = function(e) {
		if (65 <= e && e <= 90) return e - 65;
		if (97 <= e && e <= 122) return e - 97 + 26;
		if (48 <= e && e <= 57) return e - 48 + 52;
		if (e == 43) return 62;
		if (e == 47) return 63;
		throw "c:" + e;
	};
	return a;
}, g = function(e, t) {
	let n = e, r = t, i = Array(e * t), a = {};
	a.setPixel = function(e, t, r) {
		i[t * n + e] = r;
	}, a.write = function(e) {
		e.writeString("GIF87a"), e.writeShort(n), e.writeShort(r), e.writeByte(128), e.writeByte(0), e.writeByte(0), e.writeByte(0), e.writeByte(0), e.writeByte(0), e.writeByte(255), e.writeByte(255), e.writeByte(255), e.writeString(","), e.writeShort(0), e.writeShort(0), e.writeShort(n), e.writeShort(r), e.writeByte(0);
		let t = s(2);
		e.writeByte(2);
		let i = 0;
		for (; t.length - i > 255;) e.writeByte(255), e.writeBytes(t, i, 255), i += 255;
		e.writeByte(t.length - i), e.writeBytes(t, i, t.length - i), e.writeByte(0), e.writeString(";");
	};
	let o = function(e) {
		let t = e, n = 0, r = 0, i = {};
		return i.write = function(e, i) {
			if (e >>> i) throw "length over";
			for (; n + i >= 8;) t.writeByte(255 & (e << n | r)), i -= 8 - n, e >>>= 8 - n, r = 0, n = 0;
			r = e << n | r, n += i;
		}, i.flush = function() {
			n > 0 && t.writeByte(r);
		}, i;
	}, s = function(e) {
		let t = 1 << e, n = (1 << e) + 1, r = e + 1, a = c();
		for (let e = 0; e < t; e += 1) a.add(String.fromCharCode(e));
		a.add(String.fromCharCode(t)), a.add(String.fromCharCode(n));
		let s = p(), l = o(s);
		l.write(t, r);
		let u = 0, d = String.fromCharCode(i[u]);
		for (u += 1; u < i.length;) {
			let e = String.fromCharCode(i[u]);
			u += 1, a.contains(d + e) ? d += e : (l.write(a.indexOf(d), r), a.size() < 4095 && (a.size() == 1 << r && (r += 1), a.add(d + e)), d = e);
		}
		return l.write(a.indexOf(d), r), l.write(n, r), l.flush(), s.toByteArray();
	}, c = function() {
		let e = {}, t = 0, n = {};
		return n.add = function(r) {
			if (n.contains(r)) throw "dup key:" + r;
			e[r] = t, t += 1;
		}, n.size = function() {
			return t;
		}, n.indexOf = function(t) {
			return e[t];
		}, n.contains = function(t) {
			return e[t] !== void 0;
		}, n;
	};
	return a;
}, _ = function(e, t, n) {
	let r = g(e, t);
	for (let i = 0; i < t; i += 1) for (let t = 0; t < e; t += 1) r.setPixel(t, i, n(t, i));
	let i = p();
	r.write(i);
	let a = m(), o = i.toByteArray();
	for (let e = 0; e < o.length; e += 1) a.writeByte(o[e]);
	return a.flush(), "data:image/gif;base64," + a;
};
e.stringToBytes, new Intl.Segmenter(void 0, { granularity: "grapheme" });
// src/webui/account.ts
async function v(t) {
	let { ui: n, signal: r } = t, i = n.h("div", "parlor-account");
	t.root.append(i);
	function a() {
		let e = n.msgline();
		return e.setAttribute("role", "status"), e;
	}
	function o(e, t = "", n = !1) {
		e.textContent = t, e.classList.toggle("bad", n);
	}
	async function s(e, t, n) {
		if (!e.disabled) {
			e.disabled = !0, o(t);
			try {
				await n();
			} catch (e) {
				r.aborted || o(t, e instanceof Error ? e.message : String(e), !0);
			} finally {
				e.disabled = !1;
			}
		}
	}
	function c(e, t, i) {
		let c = n.h("form", "parlor-account-form"), l = n.button(t);
		l.type = "submit";
		let u = n.actions(), d = a();
		return u.append(l, d), c.append(...e, u), c.addEventListener("submit", (e) => {
			e.preventDefault(), s(l, d, async () => {
				let e = await i();
				r.aborted || o(d, e);
			});
		}, { signal: r }), c;
	}
	let l = await t.invoke("info");
	if (r.aborted) return;
	let u = n.sheet({ title: "手机扫码登录" }), d = n.h("div", "parlor-account-mobile"), f = n.h("div"), p = n.button("生成登录二维码", { variant: "primary" }), m = a(), h = n.h("img", "parlor-account-qr");
	h.alt = "手机浏览器登录二维码", h.hidden = !0;
	let g = n.actions();
	g.append(p, m), f.append(n.h("p", null, l.parentAvailable ? "请用自己的手机扫码，勿转发二维码。二维码 5 分钟内可用一次。浏览器确认后即可进入家长页。" : "连接会馆网关后可以扫码登录。"), g), d.append(f, h), u.body.append(d), p.disabled = !l.parentAvailable;
	let _;
	function v() {
		h.hidden = !0, h.removeAttribute("src");
	}
	p.addEventListener("click", () => {
		s(p, m, async () => {
			_?.dispose(), v();
			let { url: n, expiresInMs: i } = await t.invoke("mobile-login");
			if (r.aborted) return;
			let a = e(0, "M");
			a.addData(n), a.make(), h.src = a.createDataURL(5, 20), h.hidden = !1, p.textContent = "重新生成", o(m, "请在手机上确认登录。"), _ = t.timeout(() => {
				v(), o(m, "二维码已过期，可以重新生成。");
			}, i);
		});
	}, { signal: r });
	let y = n.sheet({ title: "家长账户" }), b = a(), x = n.button("重新读取");
	x.hidden = !0;
	let S = n.input();
	S.required = !0, S.maxLength = 24;
	let C = c([n.field("家长显示名", S)], "保存家长显示名", async () => {
		let e = await t.invoke("parent-name", [S.value]);
		return S.value = e.displayName, "已保存家长显示名。";
	}), w = n.input();
	w.autocomplete = "username", w.required = !0, w.maxLength = 48;
	let T = n.input({ type: "password" });
	T.autocomplete = "new-password", T.required = !0;
	let E = n.input({ type: "password" });
	E.autocomplete = "new-password", E.required = !0;
	let D = c([
		n.field("家长登录名", w),
		n.field("新密码", T),
		n.field("确认新密码", E)
	], "保存登录名和密码", async () => {
		if ([...T.value].length < 12) throw Error("密码至少 12 个字符");
		if (T.value !== E.value) throw Error("两次输入的密码不一致");
		let e = await t.invoke("credentials", [w.value, T.value]);
		return w.value = e.loginName, T.value = E.value = "", "已保存。其他设备需重新登录会馆。";
	});
	C.hidden = D.hidden = !0, y.body.append(b, x, C, D);
	async function O() {
		o(b, "正在读取家长账户…");
		try {
			let e = await t.invoke("parent-profile");
			if (r.aborted) return;
			S.value = e.parentName, w.value = e.loginName ?? "", C.hidden = D.hidden = !1, x.hidden = !0, o(b);
		} catch (e) {
			throw x.hidden = !1, e;
		}
	}
	x.addEventListener("click", () => {
		s(x, b, O);
	}, { signal: r });
	let k = n.sheet({ title: "Coo 显示名" }), A = n.input({
		value: l.cooName,
		placeholder: l.defaultCooName
	});
	A.maxLength = 24, k.body.append(n.h("p", null, "这是 Coo 在茶室里的席位名。留空时使用 Coo 自己的显示名。"), c([n.field("茶室显示名", A)], "保存 Coo 显示名", async () => {
		let e = await t.invoke("coo-name", [A.value]);
		return A.value = e.cooName, e.pending ? "已保存，重新入座后使用新名字。" : "已保存 Coo 显示名。";
	})), i.append(u.el, y.el, k.el), l.parentAvailable ? await s(x, b, O) : o(b, "连接会馆网关后可以管理家长账户。");
}
// src/web/story-archive.js
function y(e, { list: t, detail: n, time: r, image: i, active: a = () => !0 }) {
	let o = (t, n = "") => {
		let r = e.ownerDocument.createElement(t);
		return r.textContent = n, r;
	}, s = o("details"), c = o("p");
	c.setAttribute("aria-live", "polite");
	let l = o("div"), u = o("button", "更早的场次"), d = o("button", "刷新");
	u.type = d.type = "button", u.hidden = !0, s.append(o("summary", "说书记录"), d, c, l, u), e.append(s);
	let f = null, p = !1, m = !1, h = async (e = !1) => {
		if (!p && a()) {
			p = !0, u.disabled = d.disabled = !0, c.textContent = "正在读取说书记录…";
			try {
				let s = await t(e ? f : null);
				if (!a()) return;
				e || l.replaceChildren();
				for (let e of s.rounds) {
					let t = o("details"), s = o("article"), c = o("button", "重新读取正文");
					c.type = "button", t.append(o("summary", `${e.title} · ${e.speaker} · ${r(e.startedAt)}`), s), l.append(t);
					let u = !1, d = !1, f = async () => {
						if (t.open && !d && !u && a()) {
							u = !0, s.textContent = "正在读取正文…";
							try {
								let r = await n(e.id);
								if (!a() || !t.isConnected) return;
								let c = [];
								for (let n of r.parts) if (!n.blocks) c.push(o("p", n.text));
								else for (let r of n.blocks) {
									if (r.type === "text") {
										c.push(o("p", r.text));
										continue;
									}
									let n = o("figure"), s = r.alt || "说书插图", l = o("button", "查看插图");
									l.type = "button";
									let u = o("img");
									u.alt = s, u.style.maxWidth = "100%";
									let d = () => {
										l.disabled = !1, l.textContent = "插图已过期或暂不可用，点击重试";
									};
									u.onerror = d, u.onload = () => {
										a() && l.replaceWith(u);
									}, l.onclick = async () => {
										l.disabled = !0;
										try {
											let n = i ? await i(e.id, r.imageId) : "/v1/story/rounds/" + encodeURIComponent(e.id) + "/images/" + encodeURIComponent(r.imageId) + "?size=display";
											a() && t.isConnected && (u.src = n);
										} catch {
											d();
										}
									}, n.append(l, o("figcaption", s)), c.push(n);
								}
								s.replaceChildren(...c), d = !0;
							} catch (e) {
								a() && s.replaceChildren(o("p", e.message), c);
							} finally {
								u = !1;
							}
						}
					};
					t.addEventListener("toggle", f), c.addEventListener("click", f);
				}
				f = s.next, u.hidden = !f, c.textContent = l.childElementCount ? "" : "还没有说书记录。", m = !0;
			} catch (e) {
				a() && (c.textContent = e.message);
			} finally {
				p = !1, u.disabled = d.disabled = !1;
			}
		}
	};
	s.addEventListener("toggle", () => {
		s.open && !m && h();
	}), d.addEventListener("click", () => void h()), u.addEventListener("click", () => void h(!0));
}
// src/webui/portraits.ts
function b(e, t, n, r = "") {
	let i = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
    <circle cx="24" cy="24" r="24" fill="${e}"/>
    <g fill="${t}">${n}<ellipse cx="24" cy="28" rx="17" ry="13"/></g>
    ${r}
    <g fill="#3c342e"><ellipse cx="17" cy="27" rx="1.65" ry="2"/><ellipse cx="31" cy="27" rx="1.65" ry="2"/><path d="M22 30h4q0 4-4 0"/></g>
    <path d="M21 33q1.5 2 3-.5q1.5 2.5 3 .5" fill="none" stroke="#664837" stroke-width="1.1"/>
    <path d="M12 31h3m18 0h3" stroke="#ed977c" stroke-width="2.5" opacity=".7" stroke-linecap="round"/>
  </svg>`;
	return `url("data:image/svg+xml,${encodeURIComponent(i)}")`;
}
var x = b("#d2e8dc", "#fcf8e8", "<path d=\"M14 25Q5 2 15 5Q21 8 21 19M27 19Q28 3 35 5Q42 8 34 26\"/><path d=\"M14 10l3 10m16-10-3 10\" stroke=\"#efb7a5\" stroke-width=\"3\" stroke-linecap=\"round\"/>"), S = [
	b("#e7e2f6", "#777396", "<path d=\"M9 25L11 8L21 16H27L37 8L39 25\"/>", "<path fill=\"#fff5e8\" d=\"M24 21Q20 30 12 36Q24 46 36 36Q27 30 24 21\"/>"),
	b("#fae4ce", "#e9914c", "<path d=\"M9 30Q4 3 9 7L22 17H26L39 7Q45 6 39 30\"/><path d=\"M12 20L10 12L18 18M36 20L38 12L30 18\" fill=\"#ffc68c\"/>", "<path fill=\"#fff7dd\" d=\"M7 26Q19 25 24 33Q29 25 41 26Q40 41 24 41T7 26\"/>"),
	b("#dce7f5", "#fffdf8", "<circle cx=\"14\" cy=\"19\" r=\"8\"/><circle cx=\"24\" cy=\"15\" r=\"9\"/><circle cx=\"34\" cy=\"19\" r=\"8\"/>")
];
function C(e, t) {
	if (t) return x;
	let n = 0;
	for (let t of e) n = n * 5 + t.charCodeAt(0) >>> 0;
	return S[n % S.length];
}
// src/webui/client.ts
var w = 288e5, T = (e) => new Date(e + w).toISOString().slice(0, 19).replace("T", " ");
async function E(e) {
	let t = e.root.ownerDocument;
	function n(e, n = "") {
		let r = t.createElement(e);
		return r.textContent = n, r;
	}
	let r = n("section");
	r.className = "parlor-history-panel";
	let i = e.root.querySelector?.("[data-rooms]"), a = !!i, o = e.root.querySelector?.("[data-reader]") ?? e.root, s = [];
	function c(t, r) {
		let i = n("button", t);
		return i.type = "button", i.addEventListener("click", r, { signal: e.signal }), s.push(i), i;
	}
	function l(e) {
		let t = n("div");
		return t.className = "ph-" + e, t;
	}
	let u = "conversation", d = l("tabs"), f = l("content"), p = n("form"), m = n("details"), h = l("extra");
	m.append(n("summary", "筛选"), h);
	let g = n("input");
	g.type = "search", g.placeholder = "搜人名或消息", g.maxLength = 200, g.name = "search", g.setAttribute("aria-label", g.placeholder);
	let _ = n("input");
	_.type = "search", _.placeholder = "搜索厅名或厅号", _.setAttribute("aria-label", _.placeholder);
	let v = n("input");
	v.type = "datetime-local", v.required = !0, v.name = "from";
	let b = n("input");
	b.type = "datetime-local", b.required = !0, b.name = "until";
	let x = n("select");
	x.name = "room", x.setAttribute("aria-label", "选择客厅");
	let S = n("option", "全部客厅");
	S.value = "", x.append(S);
	let w = n("select");
	w.name = "direction";
	for (let [e, t] of [
		["", "全部"],
		["received", "孩子收到"],
		["sent", "孩子发出"]
	]) {
		let r = n("option", t);
		r.value = e, w.append(r);
	}
	let E = n("select");
	E.name = "presence";
	for (let [e, t] of [["", "显示全部"], ["hide", "隐藏 Coo／家长进出"]]) {
		let r = n("option", t);
		r.value = e, E.append(r);
	}
	for (let [e, t] of [
		["开始（北京时间）", v],
		["结束（不含此时刻）", b],
		["收发", w],
		["进出提示", E]
	]) {
		let r = n("label", e);
		r.append(t), h.append(r);
	}
	let D = n("button", "查询");
	D.type = "submit";
	let O = n("button", "导出当前范围");
	O.type = "button";
	let k = n("select");
	k.setAttribute("aria-label", "时间范围");
	for (let [e, t] of [
		["today", "今天"],
		["previous", "昨天"],
		["week", "近 7 天"],
		["custom", "自定义"]
	]) {
		let r = n("option", t);
		r.value = e, k.append(r);
	}
	let A = l("range");
	A.append(x, k);
	let ee = l("actions");
	ee.append(g, D, m, O), a || h.append(_);
	let j = n("button", "应用筛选");
	j.type = "submit", h.append(j), p.append(A, ee);
	let M = n("p");
	M.className = "parlor-history-info";
	let N = n("p");
	N.setAttribute("role", "status"), N.setAttribute("aria-live", "polite");
	let P = n("section");
	P.setAttribute("aria-label", "消息记录");
	let F = n("button", "更早的消息");
	F.type = "button", F.hidden = !0;
	let I = n("section");
	I.setAttribute("aria-label", "说书记录");
	let te = n("h1", "全部客厅"), ne = l("heading"), L = n("details");
	L.className = "ph-about", L.append(n("summary", "档案说明"), M, n("p", "收发对话包括孩子发出、宿主确认写入主会话和查看工具调取的消息。送达不代表逐条读懂。旧档案缺少回执，请在全部档案查看。"), n("p", "本机保存消息和已下载的说书插图，不随服务器 7 天回放清理。局中或离线时私密牌桌通知暂不展示。"));
	let R = c("列表", () => {
		let e = R.textContent === "列表";
		P.className = e ? "ph-list" : "", R.textContent = e ? "时间线" : "列表";
	}), z = l("meta");
	a && z.append(R), z.append(L);
	let re = [
		"conversation",
		"all",
		"stories"
	].map((e, t) => {
		let n = c([
			"收发对话",
			"全部档案",
			"说书记录"
		][t], () => {
			u = e, B(), e !== "stories" && $();
		});
		return d.append(n), n;
	});
	function B() {
		re.forEach((e, t) => e.setAttribute("aria-pressed", String(t === [
			"conversation",
			"all",
			"stories"
		].indexOf(u)))), f.hidden = u === "stories", I.hidden = !f.hidden, R.hidden = f.hidden, te.textContent = f.hidden ? "说书记录" : q(x.value), f.hidden && se && (se.open = !0);
	}
	let ie = n("p"), ae = n("div");
	I.append(ie, ae), a && r.append(te), ne.append(d, z);
	let oe = l("summary"), V = n("strong");
	oe.append(V, N), f.append(p, oe, P, F), r.append(ne, f, I), o.append(r), y(ae, {
		time: T,
		list: (t) => e.invoke("stories", [t ? { before: t } : {}]),
		detail: (t) => e.invoke("stories", [{ id: t }]),
		image: (t, n) => e.invoke("stories", [{
			id: t,
			imageId: n
		}]),
		active: () => !e.signal.aborted
	});
	let se = ae.querySelector?.("details");
	s.push(v, b, x, w, E, D, O, F, g, k, j, _);
	let H = /* @__PURE__ */ new Set();
	e.own({ dispose() {
		for (let e of H) URL.revokeObjectURL(e);
		H.clear();
	} });
	let U = null, W = null, G = !1, K = 0, ce = [], le = /* @__PURE__ */ new Map(), q = (e) => e ? e === "hall" ? "大厅" : le.get(e) || e : "全部客厅", J = l("rooms");
	i?.append(_, J);
	function ue() {
		let e = x.value, t = _.value.trim().toLowerCase();
		x.replaceChildren(), x.append(S), J.replaceChildren();
		for (let r of ["", ...ce]) {
			let a = q(r), o = !r || (a + " " + r).toLowerCase().includes(t);
			if (r && (o || r === e)) {
				let e = n("option", a === r ? r : a + " · " + r);
				e.value = r, x.append(e);
			}
			if (!o || !i && !t) continue;
			let s = n("button", a);
			s.type = "button", s.title = r, r && a !== r && s.append(n("small", r)), s.setAttribute("aria-pressed", String(e === r)), s.onclick = () => {
				!G && Y() && (x.value = r, m.open = !1, u === "stories" && (u = "conversation"), B(), $());
			}, J.append(s);
		}
		x.value = e;
	}
	i || h.append(J), _.addEventListener("input", ue, { signal: e.signal });
	let Y = () => !e.signal.aborted;
	function X(e) {
		G = e;
		for (let t of s) t.disabled = e;
	}
	function Z(e, t = !1) {
		N.textContent = e, N.className = t ? "parlor-history-error" : "";
	}
	function de() {
		let e = Date.parse(v.value + "+08:00"), t = Date.parse(b.value + "+08:00");
		if (!Number.isFinite(e) || !Number.isFinite(t) || t <= e) throw Error("请选择有效的起止时间，结束时间须晚于开始时间。");
		return {
			from: e,
			until: t,
			...u === "conversation" ? { conversation: !0 } : {},
			...g.value?.trim() ? { search: g.value.trim() } : {},
			...x.value ? { room: x.value } : {},
			...w.value ? { direction: w.value } : {},
			...E.value === "hide" ? { hidePresence: !0 } : {}
		};
	}
	let Q = "";
	function fe(e) {
		for (let t of e) {
			let e = n("article"), r = n("header"), i = t.direction === "sent", a = i ? "发出" : t.delivery === "direct" ? "已送达" : t.delivery === "digest" ? "随摘要送达" : t.delivery === "lookup" ? "工具调取" : "无回执";
			e.className = ["parlor.joined", "parlor.left"].includes(t.type) ? "ph-event" : i ? "ph-sent" : "";
			let o = n("span");
			o.setAttribute("aria-hidden", "true"), o.setAttribute("style", "background-image:" + C(t.sender, i)), o.className = "ph-avatar";
			let s = T(t.ts), c = n("time", s.slice(11, 16));
			c.title = s;
			let l = n("span", q(t.room));
			l.title = t.room;
			let u = n("small", a);
			if (r.append(c, o, n("b", t.sender), l, u), t.type === "parlor.whisper") {
				let e = n("small", i ? "私聊 → " + t.recipient : "私聊");
				e.className = "ph-private", r.append(e);
			}
			let d = n("details");
			d.append(n("summary", "详情"), n("p", `${s} · ${t.sender} → ${t.recipient} · ${t.room} · ${t.type}`)), e.append(r, n("p", t.text), d), Q || (V.textContent = s.slice(0, 10) + " · 北京时间"), Q !== s.slice(0, 10) && (Q = s.slice(0, 10), e.setAttribute("data-date", Q)), P.append(e);
		}
	}
	async function pe() {
		try {
			let t = await e.invoke("info");
			if (!Y()) return;
			M.textContent = `${t.name || "孩子"} · 档案总计 ${t.count} 条${t.first === null ? "" : ` · ${T(t.first)} 至 ${T(t.last)}`}${t.syncing ? " · 正在补收历史" : ""}${t.privateHidden ? " · 私密牌桌记录已隐藏" : ""}`, ce = t.rooms, le = new Map(Object.entries(t.roomNames ?? {})), ue(), te.textContent = q(x.value), ie.textContent = t.pendingImages ? `还有 ${t.pendingImages} 张插图未保存，联网后自动重试。已过期的图片可能无法补回。` : "已保存的插图可离线查看，点击插图按钮加载。", t.error && Z(t.error, !0);
		} catch (e) {
			Y() && (M.textContent = `档案总览暂不可用（${e.message || e}）`);
		}
	}
	async function $(t = !1) {
		if (!G && Y()) {
			X(!0);
			try {
				let n = t && U ? U : de(), r = await e.invoke("query", [{
					...n,
					...t && W ? { before: W } : {}
				}]);
				if (!Y() || (t || (P.replaceChildren(), K = 0, Q = "", U = n, V.textContent = T(n.from).slice(0, 10) + " · 北京时间", m.open = !1), Z(K + r.messages.length ? `本次筛选已显示 ${K + r.messages.length} 条 · 从新到旧` : n.conversation ? "暂无匹配的对话，旧消息请切换至全部档案。" : "暂无匹配的消息。"), t || await pe(), !Y())) return;
				fe(r.messages), K += r.messages.length, W = r.next, F.hidden = !W;
			} catch (e) {
				if (!Y()) return;
				t || (P.replaceChildren(), U = null, W = null, F.hidden = !0, V.textContent = ""), Z(String(e.message || e), !0);
			} finally {
				Y() && X(!1);
			}
		}
	}
	async function me() {
		if (!G && Y()) {
			X(!0);
			try {
				let t = de(), i = [], a = null, o = 0;
				do {
					let n = await e.invoke("query", [{
						...t,
						limit: 200,
						...a ? { before: a } : {}
					}]);
					if (!Y()) return;
					i.push(...n.messages.map((e) => JSON.stringify(e) + "\n")), o += n.messages.length, a = n.next, Z(`正在导出 ${o} 条…`);
				} while (a);
				let s = URL.createObjectURL(new Blob(i, { type: "application/x-ndjson;charset=utf-8" }));
				H.add(s);
				let c = n("a");
				c.href = s, c.download = `parlor-history-${v.value.slice(0, 10)}.jsonl`, r.append(c), c.click(), c.remove(), e.timeout(() => {
					URL.revokeObjectURL(s), H.delete(s);
				}, 3e4), Z(`已导出 ${o} 条消息。`);
			} catch (e) {
				Y() && Z(String(e.message || e), !0);
			} finally {
				Y() && X(!1);
			}
		}
	}
	p.addEventListener("submit", (e) => {
		e.preventDefault(), $();
	}, { signal: e.signal }), F.addEventListener("click", () => {
		$(!0);
	}, { signal: e.signal }), O.addEventListener("click", () => {
		me();
	}, { signal: e.signal });
	function he() {
		let e = Date.parse(T(Date.now()).slice(0, 10) + "T00:00:00+08:00"), t = k.value === "week" ? 6 : +(k.value === "previous");
		v.value = T(e - t * 864e5).slice(0, 10) + "T00:00", b.value = T(e + (k.value === "previous" ? 0 : 864e5)).slice(0, 10) + "T00:00";
	}
	k.addEventListener("change", () => {
		k.value === "custom" ? (m.open = !0, v.focus()) : (he(), $());
	}, { signal: e.signal });
	for (let t of [v, b]) t.addEventListener("input", () => {
		k.value = "custom";
	}, { signal: e.signal });
	x.addEventListener("change", () => {
		$();
	}, { signal: e.signal }), he(), B(), await $();
}
var D = { panels: {
	history: { mount: E },
	account: { mount: v }
} };
export { D as default };
