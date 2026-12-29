/** @type {import('./_venera_.js')} */
// ============================================================
// 漫蛙吧（manwaba）v1.1.0
// 在原版 1.0.5 基础上做的优化：
//   1. API 域名改为 www.manwacx.cc（旧域名 301 会把 POST 变 GET 导致分类 405），并支持自动回退
//   2. 所有 URL 参数用 encodeURIComponent 编码（搜索词带空格 / & / # 不再出错）
//   3. API 请求补齐 UA / Referer / JSON Content-Type，POST 不再 415
//   4. 修正详情/分类里“连载中/已完结”状态写反的问题
//   5. 图源更新为站点当前 5 个线路，去掉已失效的 tu.mhttu.cc；封面旧域名继续兼容
//   6. 测速结果带 12 小时有效期，不再每次启动都测；失败节点不会排到前面；连续失败自动降级
//   7. 分类/搜索按 total 计算真实 maxPage；章节一次拉 1000 条减少往返；封面/详情/章节缓存带容量上限
// ============================================================
class ManWaBa extends ComicSource {

  // name of the source
  name = "漫蛙吧";

  // unique id of the source
  key = "manwaba";

  version = "1.1.0";

  minAppVersion = "1.4.0";

  // update url
  url = "https://cdn.jsdelivr.net/gh/venera-app/venera-configs@main/manwaba.js";

  // API 主域名（2026-12 迁移：manwacs.cc -> manwacx.cc）
  api = "https://www.manwacx.cc/api";

  init() {
    // ---------- 常量 ----------
    this.UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
    this.DETAIL_TTL = 5 * 60 * 1000;
    this.EP_TTL = 10 * 60 * 1000;
    this.MAX_DETAIL_CACHE = 40;
    this.MAX_EP_CACHE = 80;
    this.SPEEDTEST_TTL = 12 * 3600 * 1000;
    this.API_FAILOVER_CODES = [403, 405, 429, 502, 503, 504, 521, 522, 524, 525];

    this.logger = {
      error: (msg) => log("error", this.name, msg),
      info: (msg) => log("info", this.name, msg),
      warn: (msg) => log("warning", this.name, msg),
    };

    // ---------- API 域名池（自动回退） ----------
    this.apiBasesDefault = ["https://www.manwacx.cc", "https://www.manwacs.cc"];
    this.apiBases = this.apiBasesDefault.slice();
    try {
      const saved = this.loadData && this.loadData("apiOrder");
      if (Array.isArray(saved)) {
        const merged = [];
        saved.forEach((b) => {
          if (this.apiBasesDefault.indexOf(b) >= 0 && merged.indexOf(b) < 0) merged.push(b);
        });
        this.apiBasesDefault.forEach((b) => {
          if (merged.indexOf(b) < 0) merged.push(b);
        });
        this.apiBases = merged;
      }
    } catch (e) {}

    this._apiBase = () => this.apiBases[0];
    this._rememberApiBase = (base) => {
      if (this.apiBases[0] === base) return;
      this.apiBases = [base].concat(this.apiBases.filter((b) => b !== base));
      try {
        this.saveData && this.saveData("apiOrder", this.apiBases.slice());
      } catch (e) {}
    };

    // 网关类错误 / 网络错误才换备用域名；404 这类业务错误不重试
    this._shouldFailover = (e) => {
      const s = String(e && e.message ? e.message : e);
      const m = /^HTTP (\d{3})/i.exec(s);
      if (m) return this.API_FAILOVER_CODES.indexOf(parseInt(m[1], 10)) >= 0;
      if (/code (400|404)/.test(s)) return false;
      return true;
    };

    // 统一请求入口：拼参数（编码） -> 失败时切换备用域名
    this.fetchJson = async (path, opts = {}) => {
      const method = (opts.method || "GET").toUpperCase();
      let query = "";
      if (opts.params) {
        const parts = [];
        for (const k in opts.params) {
          const v = opts.params[k];
          if (v === undefined || v === null) continue;
          parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(v));
        }
        if (parts.length) query = "?" + parts.join("&");
      }
      let lastErr = null;
      for (let i = 0; i < this.apiBases.length; i++) {
        const base = this.apiBases[i];
        const url = base + "/api" + path + query;
        try {
          const json = await this._requestJson(base, url, method, opts.headers, opts.payload);
          this._rememberApiBase(base);
          return json;
        } catch (e) {
          lastErr = e;
          if (!this._shouldFailover(e)) break;
          this.logger.warn("API 请求失败，尝试下一个域名: " + base + " -> " + e);
        }
      }
      throw lastErr;
    };

    this._requestJson = async (base, url, method, headers, payload) => {
      const h = {
        "User-Agent": this.UA,
        "Referer": base + "/",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9",
      };
      if (headers) {
        for (const k in headers) h[k] = headers[k];
      }
      let body = payload;
      if (method !== "GET" && method !== "HEAD" && body !== undefined && body !== null) {
        if (!h["Content-Type"]) h["Content-Type"] = "application/json";
      }
      const res = await Network.sendRequest(method, url, h, body);
      if (res.status !== 200) {
        throw "HTTP " + res.status;
      }
      let json;
      try {
        json = JSON.parse(res.body);
      } catch (e) {
        throw "响应解析失败";
      }
      if (json && typeof json.code !== "undefined" && Number(json.code) !== 200) {
        throw (json.msg || "接口返回错误") + " (code " + json.code + ")";
      }
      return json;
    };

    // ---------- 时间 ----------
    // Venera 的 updateTime 只认 YYYY-MM-DD
    this.formatTs = (ts) => {
      const n = Number(ts);
      if (!n || n <= 0) return undefined;
      const d = new Date(n * 1000);
      if (isNaN(d.getTime())) return undefined;
      const pad = (v) => (v < 10 ? "0" + v : "" + v);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    };

    // ---------- 状态映射 ----------
    // 详情 / 分类：1 = 连载中，0 = 已完结
    this._statusText = (status) => (Number(status) === 1 ? "连载中" : "已完结");
    // 搜索接口的 status 语义相反：0 = 连载中，1 = 已完结
    this._searchStatusText = (status) => (Number(status) === 0 ? "连载中" : "已完结");

    // ---------- 图源 ----------
    // 站点阅读页 window.IMAGE_SOURCES / 线路列表当前给出的 5 个图源
    this.imageHostsDefault = [
      "https://38.246.114.12:8067", // 高速源
      "https://52.128.238.250:5367", // 稳定源
      "https://38.147.106.154:8088", // 线路2
      "https://tu.mwzu.cc", // 备用源（规范地址）
      "https://mwtusi.cc", // 线路4
    ];
    this.canonicalImageHost = "https://tu.mwzu.cc";
    this.imageHosts = this.imageHostsDefault.slice();
    this._speedTestExpire = 0;
    this._speedTesting = false;
    this._hostFails = {};

    // 读取上次测速结果（兼容旧版纯数组格式；未知/已下线的 host 会被丢弃）
    this._loadHostOrder = () => {
      let order = null;
      let expire = 0;
      try {
        const saved = this.loadData && this.loadData("imageHostOrder");
        if (Array.isArray(saved)) {
          order = saved; // 旧版格式：没有时间戳，下次会重新测速
        } else if (saved && Array.isArray(saved.order)) {
          order = saved.order;
          const ts = Number(saved.ts) || 0;
          const ttl = Number(saved.ttl) || this.SPEEDTEST_TTL;
          expire = ts ? ts + ttl : 0;
        }
      } catch (e) {}
      const merged = [];
      if (order) {
        order.forEach((h) => {
          if (this.imageHostsDefault.indexOf(h) >= 0 && merged.indexOf(h) < 0) merged.push(h);
        });
      }
      this.imageHostsDefault.forEach((h) => {
        if (merged.indexOf(h) < 0) merged.push(h);
      });
      this.imageHosts = merged;
      this._speedTestExpire = expire;
    };
    // ttl：本次顺序的有效期（毫秒），到期后会重新测速
    this._saveHostOrder = (ttl) => {
      const ttlMs = ttl || this.SPEEDTEST_TTL;
      this._speedTestExpire = Date.now() + ttlMs;
      try {
        this.saveData && this.saveData("imageHostOrder", {
          order: this.imageHosts.slice(),
          ts: Date.now(),
          ttl: ttlMs,
        });
      } catch (e) {}
    };
    this._loadHostOrder();

    // ---------- 测速 ----------
    this._maybeSpeedTest = () => {
      if (this._speedTesting) return;
      if (this._speedTestExpire && Date.now() < this._speedTestExpire) return;
      this._speedTesting = true;
      const that = this;
      const hosts = this.imageHosts.slice();
      const probe = (host) => new Promise((resolve) => {
        let finished = false;
        const finish = (ok, ms) => {
          if (finished) return;
          finished = true;
          resolve({ host, ok, ms });
        };
        const start = Date.now();
        let req;
        try {
          req = Network.sendRequest("GET", host + "/speedtest.ico", {
            "User-Agent": that.UA,
            "Referer": that._apiBase() + "/",
            "Accept": "*/*",
          });
        } catch (e) {
          finish(false, 0);
          return;
        }
        Promise.resolve(req).then(
          (res) => finish(!!res && res.status === 200, Date.now() - start),
          () => finish(false, 0)
        );
        // 单路超过 3s 视为不可用
        setTimeout(() => finish(false, 0), 3000);
      });
      Promise.all(hosts.map(probe)).then(
        (results) => {
          that._speedTesting = false;
          const good = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
          if (good.length === 0) {
            // 全部失败：保留原顺序，不写入坏结果
            return;
          }
          const bad = results.filter((r) => !r.ok).map((r) => r.host);
          that.imageHosts = good.map((r) => r.host).concat(bad);
          // 有节点测速失败时缩短有效期（2 小时），避免一次网络抖动把好源压 12 小时
          that._saveHostOrder(bad.length > 0 ? 2 * 3600 * 1000 : that.SPEEDTEST_TTL);
          that.logger.info(
            "图源测速: " +
              results.map((r) => r.host + "=" + (r.ok ? r.ms + "ms" : "失败")).join(", ")
          );
        },
        () => {
          that._speedTesting = false;
        }
      );
    };
    this._maybeSpeedTest();

    // 某个图源连续失败 2 次（且当前排第一）就降级到末尾
    this._reportHostFailure = (host) => {
      this._hostFails[host] = (this._hostFails[host] || 0) + 1;
      if (this._hostFails[host] >= 2 && this.imageHosts.length > 1 && this.imageHosts[0] === host) {
        const rest = this.imageHosts.filter((h) => h !== host);
        rest.push(host);
        this.imageHosts = rest;
        this._hostFails = {};
        this._saveHostOrder(6 * 3600 * 1000);
        this.logger.warn("图源连续失败，已降级到末位: " + host);
      }
    };
    this._reportHostSuccess = (host) => {
      if (host) this._hostFails[host] = 0;
    };

    // ---------- 图片地址规范化 ----------
    // 旧站点域名 / 旧图源域名 / 裸 IP 统一换成规范地址（https + tu.mwzu.cc）。
    // 收藏里保存的旧封面地址也靠这里兜底；实际请求时再映射到当前最快图源。
    this._isKnownImageHost = (host) => {
      for (let i = 0; i < this.imageHosts.length; i++) {
        if (this.imageHosts[i].slice(8).toLowerCase() === host) return true;
      }
      const suffixes = ["mhttu.cc", "mwzu.cc", "mwtusi.cc", "mhtmh.org", "mhtmh.cc", "mwuu.cc"];
      for (let i = 0; i < suffixes.length; i++) {
        const s = suffixes[i];
        if (host === s || host.slice(-(s.length + 1)) === "." + s) return true;
      }
      return (
        host === "52.128.238.250:5367" ||
        host === "38.246.114.12:8067" ||
        host === "38.147.106.154:8088"
      );
    };
    this.fixImageUrl = (url) => {
      if (!url) return url;
      let u = String(url).trim();
      if (u.indexOf("//") === 0) u = "https:" + u;
      if (u.indexOf("http://") === 0) u = "https://" + u.slice(7);
      const m = /^https?:\/\/([^\/]+)(\/.*)?$/i.exec(u);
      if (!m) return u;
      const host = m[1].toLowerCase();
      if (this._isKnownImageHost(host)) return this.canonicalImageHost + (m[2] || "");
      return u;
    };
    this._hostOf = (url) => {
      const m = /^https?:\/\/([^\/]+)/i.exec(String(url));
      return m ? m[1] : "";
    };
    // 把已知图源域名替换成指定图源；未知域名原样返回
    this.withImageHost = (url, host) => {
      const hostNow = this._hostOf(url);
      for (let i = 0; i < this.imageHosts.length; i++) {
        if (this.imageHosts[i].slice(8) === hostNow) {
          return String(url).replace(/^https?:\/\/[^\/]+/i, host);
        }
      }
      return url;
    };

    // ---------- 图片解密 ----------
    // 图床用 AES-256-CBC 加密：前 16 字节是 IV，其余是密文
    this.aesKey = null;
    this.getAesKey = () => {
      if (!this.aesKey) {
        this.aesKey = Convert.encodeUtf8("0B6666A0-BB59-1381-B746-a0E4C9AC");
      }
      return this.aesKey;
    };
    this._looksLikeImage = (b) => {
      if (!b || b.length <= 8) return false;
      return (
        (b[0] === 0xff && b[1] === 0xd8) || // JPEG
        (b[0] === 0x89 && b[1] === 0x50) || // PNG
        (b[0] === 0x52 && b[1] === 0x49) || // WebP (RIFF)
        (b[0] === 0x47 && b[1] === 0x49) || // GIF
        (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) // AVIF/HEIC
      );
    };

    // 图片加载配置：走当前最快的图源，失败时按 imageHosts 顺序换下一个（最多每路一次）
    this.makeImageConfig = (url, tried) => {
      tried = tried || [];
      let host = null;
      for (let i = 0; i < this.imageHosts.length; i++) {
        if (tried.indexOf(this.imageHosts[i]) < 0) {
          host = this.imageHosts[i];
          break;
        }
      }
      // 只有 URL 本身指向已知图源时才做多路轮换
      const urlHost = this._hostOf(url);
      let known = false;
      for (let i = 0; i < this.imageHosts.length; i++) {
        if (this.imageHosts[i].slice(8).toLowerCase() === urlHost.toLowerCase()) {
          known = true;
          break;
        }
      }
      const fetchUrl = host ? this.withImageHost(url, host) : url;
      const that = this;
      const config = {
        url: fetchUrl,
        headers: {
          "User-Agent": this.UA,
          "Referer": this._apiBase() + "/",
          "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        },
        onResponse: function (buffer) {
          that._reportHostSuccess(host);
          // 兼容不同 Venera 版本：入参可能是 ArrayBuffer / Uint8Array / 普通 Array
          let bytes;
          if (buffer instanceof ArrayBuffer) {
            bytes = new Uint8Array(buffer);
          } else if (ArrayBuffer.isView(buffer)) {
            bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          } else {
            bytes = new Uint8Array(buffer);
          }
          const len = bytes.length;
          const base = bytes.byteOffset;
          const whole = base === 0 && len === bytes.buffer.byteLength;
          // 已经是常见明文图片格式则原样返回
          if (len < 32 || that._looksLikeImage(bytes)) {
            return whole ? bytes.buffer : bytes.buffer.slice(base, base + len);
          }

          let decrypted;
          try {
            const iv = bytes.buffer.slice(base, base + 16);
            const ciphertext = bytes.buffer.slice(base + 16, base + len);
            decrypted = new Uint8Array(
              Convert.decryptAesCbc(ciphertext, that.getAesKey(), iv)
            );
          } catch (e) {
            throw "图片解密失败: " + e;
          }
          let outLen = decrypted.length;
          const pad = decrypted[outLen - 1];
          if (pad >= 1 && pad <= 16 && pad <= outLen) outLen -= pad;
          // 解密结果必须是有效图片，否则抛出异常交给 onLoadFailed 换源重试
          if (outLen <= 8 || !that._looksLikeImage(decrypted.subarray(0, outLen))) {
            throw "图片解密结果无效";
          }
          if (outLen === decrypted.buffer.byteLength) return decrypted.buffer;
          return decrypted.buffer.slice(0, outLen);
        },
      };
      // 已知图源才做多路重试；试过的 host 不再重复
      if (known && tried.length + 1 < this.imageHosts.length) {
        config.onLoadFailed = function () {
          that._reportHostFailure(host);
          return that.makeImageConfig(url, tried.concat([host]));
        };
      }
      return config;
    };

    // ---------- 缓存 ----------
    this.detailCache = {};
    this.epCache = {};
    this._pruneCache = (cache, max) => {
      const keys = Object.keys(cache);
      if (keys.length <= max) return;
      keys.sort((a, b) => (cache[a].t || 0) - (cache[b].t || 0));
      for (let i = 0; i < keys.length - max; i++) delete cache[keys[i]];
    };
    this.makeDetails = (info) => {
      const chapters = new Map();
      info.chapters.forEach((c) => chapters.set(c[0], c[1]));
      return new ComicDetails({
        title: info.title,
        subTitle: info.subTitle,
        cover: info.cover,
        tags: Object.assign({}, info.tags),
        chapters,
        description: info.description,
        updateTime: info.updateTime,
        uploadTime: info.uploadTime,
      });
    };
  }

  // explore page list
  explore = [
    {
      // title of the page.
      // title is used to identify the page, it should be unique
      title: this.name,

      /// multiPartPage or multiPageComicList or mixed
      type: "singlePageWithMultiPart",

      load: async (page) => {
        const data = (await this.fetchJson("/home", {
          params: { page: 1, pageSize: 6, type: "", flag: false },
        })).data || {};
        const sections = {
          热门: data.comicList || [],
          最新完整版: data.gufengList || [],
          最新更新: data.xuanhuanList || [],
          热门收藏: data.xiaoyuanList || [],
        };
        const result = {};
        for (const key in sections) {
          result[key] = sections[key].map((comic) => new Comic({
            id: String(comic.id),
            title: comic.title,
            subTitle: comic.author,
            cover: this.fixImageUrl(comic.pic),
            tags: (comic.tags || "").split(",").filter((t) => t),
          }));
        }
        return result;
      },
    },
  ];

  // categories
  category = {
    title: this.name,
    parts: [
      {
        name: "类型",
        type: "fixed",
        categories: [
          "全部", "热血", "玄幻", "恋爱", "冒险", "古风", "都市", "穿越", "奇幻", "其他",
          "搞笑", "少男", "战斗", "重生", "逆袭", "爆笑", "少年", "后宫", "系统", "BL",
          "韩漫", "完整版", "19r", "台版",
        ],
        itemType: "category",
        categoryParams: [
          "", "热血", "玄幻", "恋爱", "冒险", "古风", "都市", "穿越", "奇幻", "其他",
          "搞笑", "少男", "战斗", "重生", "逆袭", "爆笑", "少年", "后宫", "系统", "BL",
          "韩漫", "完整版", "19r", "台版",
        ],
      },
    ],
    enableRankingPage: false,
  };

  /// category comic loading related
  categoryComics = {
    load: async (category, param, options, page) => {
      const PAGE_SIZE = 30;
      options = options || [];
      const statusOpt = options[0] === undefined ? "2" : String(options[0]);
      const dayOpt = options[1] === undefined ? "0" : String(options[1]);
      const pathMap = {
        "": "/cate",
        "热血": "/cate/hotblooded",
        "玄幻": "/cate/xuanhuan",
        "恋爱": "/cate/romance",
        "冒险": "/cate/adventure",
        "古风": "/cate/historical",
        "都市": "/cate/urban",
        "穿越": "/cate/transmigration",
        "奇幻": "/cate/fantasy",
        "搞笑": "/cate/comedy",
        "少男": "/cate/shounen",
        "战斗": "/cate/action",
        "重生": "/cate/rebirth",
        "逆袭": "/cate/counterattack",
        "爆笑": "/cate/hilarious",
        "少年": "/cate/youth",
        "系统": "/cate/system",
        "BL": "/cate/bl",
        "韩漫": "/cate/manhwa",
        "完整版": "/cate/fullversion",
        "19r": "/cate/19plus",
        "台版": "/cate/taiwanver",
      };
      const payload = JSON.stringify({
        page: { page: page, pageSize: PAGE_SIZE },
        category: "comic",
        sort: parseInt(options[2], 10) || 0,
        comic: {
          status: statusOpt === "2" ? -1 : parseInt(statusOpt, 10) || 0,
          day: parseInt(dayOpt, 10) || 0,
          tag: param,
        },
        video: { year: 0, typeId: 0, typeId1: 0, area: "", lang: "", status: -1, day: 0 },
        novel: { status: -1, day: 0, sortId: 0 },
      });

      const res = await this.fetchJson(pathMap[param] || "/cate", {
        method: "POST",
        payload,
      });
      const data = res.data || {};
      const list = data.list || [];
      const comics = list.map((comic) => {
        const idFromUrl = String(comic.url || "").split("/").pop();
        return new Comic({
          id: idFromUrl || String(comic.id || ""),
          title: comic.title,
          subTitle: comic.author,
          cover: this.fixImageUrl(comic.pic),
          tags: (comic.tags || "").split(",").filter((t) => t),
          description: comic.intro,
          // 分类接口：1 = 连载中，0 = 已完结
          status: this._statusText(comic.status),
        });
      });
      const total = Number(data.total) || 0;
      const maxPage = total > 0 ? Math.max(page, Math.ceil(total / PAGE_SIZE)) : page;
      return { comics, maxPage };
    },
    // provide options for category comic loading
    optionList: [
      {
        // 接口的筛选值：0 = 连载中，1 = 已完结，-1 = 全部
        options: ["2-全部", "0-连载中", "1-已完结"],
      },
      {
        options: [
          "0-全部", "1-周一", "2-周二", "3-周三", "4-周四", "5-周五", "6-周六", "7-周日",
        ],
      },
      {
        options: ["0-更新", "1-新作", "2-畅销", "3-热门", "4-收藏"],
      },
    ],
  };

  /// search related
  search = {
    load: async (keyword, options, page) => {
      const pageSize = 30;
      const res = await this.fetchJson("/search", {
        params: { keyword: keyword, type: "mh", page: page, pageSize: pageSize },
      });
      const data = res.data || {};
      const list = data.list || [];
      const comics = list.map((item) => new Comic({
        id: String(item.id),
        title: item.title,
        subTitle: item.author,
        cover: this.fixImageUrl(item.cover),
        tags: (item.tags || "").split(",").filter((t) => t),
        description: item.description,
        // 搜索接口：0 = 连载中，1 = 已完结
        status: this._searchStatusText(item.status),
        updateTime: this.formatTs(item.editTime),
      }));
      const total = Number(data.total) || 0;
      return {
        comics,
        maxPage: Math.max(1, Math.ceil(total / pageSize)),
      };
    },
  };

  /// single comic related
  comic = {
    loadInfo: async (id) => {
      const cacheKey = String(id);
      const hit = this.detailCache[cacheKey];
      if (hit && Date.now() - hit.t < this.DETAIL_TTL) {
        return this.makeDetails(hit.info);
      }

      const CHAPTER_PAGE_SIZE = 1000;
      // 详情与首屏章节列表并行请求
      const [detailRes, firstChapterRes] = await Promise.all([
        this.fetchJson("/comic/" + encodeURIComponent(id)),
        this.fetchJson("/comic/chapter", {
          params: { comicId: id, page: 1, pageSize: CHAPTER_PAGE_SIZE },
        }),
      ]);
      const data = detailRes.data;
      if (!data) throw "漫画信息不存在";

      const chapterId = data.id || id;
      let chapterList = ((firstChapterRes && firstChapterRes.data) || []).slice();
      const pg = (firstChapterRes && firstChapterRes.pagination) || {};
      const total = Number(pg.total) || chapterList.length;
      const totalPages = Math.max(1, Math.ceil(total / CHAPTER_PAGE_SIZE));
      if (totalPages > 1) {
        const restPromises = [];
        for (let p = 2; p <= totalPages; p++) {
          restPromises.push(
            this.fetchJson("/comic/chapter", {
              params: { comicId: chapterId, page: p, pageSize: CHAPTER_PAGE_SIZE },
            }).then((res) => (res && res.data) || [])
          );
        }
        const rests = await Promise.all(restPromises);
        rests.forEach((list) => list.forEach((item) => chapterList.push(item)));
      }

      let description = data.intro || "";
      if (data.alias) description += "\n\n别名：" + data.alias;

      const info = {
        title: String(data.title),
        subTitle: data.author ? String(data.author) : "",
        cover: this.fixImageUrl(data.cover),
        tags: {
          类型: (data.tags || "").split(",").filter((t) => t),
          // 详情接口：1 = 连载中，0 = 已完结
          状态: this._statusText(data.status),
        },
        chapters: chapterList.map((item) => [String(item.id), String(item.title)]),
        description: description,
        updateTime: this.formatTs(data.editTime),
        uploadTime: this.formatTs(data.createTime),
      };
      this.detailCache[cacheKey] = { t: Date.now(), info: info };
      this._pruneCache(this.detailCache, this.MAX_DETAIL_CACHE);
      return this.makeDetails(info);
    },

    loadEp: async (comicId, epId) => {
      const cacheKey = "ep_" + String(epId);
      const hit = this.epCache[cacheKey];
      if (hit && Date.now() - hit.t < this.EP_TTL) {
        return { images: hit.images.slice() };
      }
      const PAGE_SIZE = 100; // 服务端上限
      const fetchPage = (p) =>
        this.fetchJson("/comic/image/" + encodeURIComponent(epId), {
          params: { page: p, page_size: PAGE_SIZE },
        });
      const collect = (res) => {
        const data = (res && res.data) || {};
        const out = [];
        (data.images || []).forEach((item) => {
          if (item && item.url) out.push(item.url);
        });
        return out;
      };
      // 先拉第 1 页，超过一页时剩余页并发拉取
      const first = await fetchPage(1);
      let images = collect(first);
      const pg = ((first && first.data) || {}).pagination || {};
      let totalPages = Number(pg.total_pages) ||
        (pg.total ? Math.ceil(Number(pg.total) / PAGE_SIZE) : 1);
      if (totalPages > 1) {
        const restPromises = [];
        for (let p = 2; p <= totalPages; p++) restPromises.push(fetchPage(p));
        const rests = await Promise.all(restPromises);
        rests.forEach((res) => {
          images = images.concat(collect(res));
        });
      }
      this.epCache[cacheKey] = { t: Date.now(), images: images.slice() };
      this._pruneCache(this.epCache, this.MAX_EP_CACHE);
      return { images };
    },

    onImageLoad: (url, comicId, epId) => {
      return this.makeImageConfig(this.fixImageUrl(url));
    },

    onThumbnailLoad: (url) => {
      return this.makeImageConfig(this.fixImageUrl(url));
    },
  };
}
