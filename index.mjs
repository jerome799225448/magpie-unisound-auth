// 云知声（maas.unisound.com）订阅接入 magpie
// 登录：账号密码（AES-CBC 加密后提交）或直接粘贴浏览器 Cookie
// 用量：读取 u-plan / token-plan 当前订阅，输出 magpie 用量卡片的进度条窗口

const PROVIDER = "unisound";
const SITE = "https://maas.unisound.com"; // 管理接口（Cookie 鉴权）
const API = "https://maas-api.unisound.com/v1"; // 推理接口（Bearer API key）
const AES_KEY = "B3C75B63648362F40BBE579E65FDE6A4"; // 前端固定密钥

const PLAN_NAMES = {
  LITE: "Lite",
  STANDARD: "Standard",
  PRO: "Pro",
  MAX: "Max",
  "T-STANDARD": "Standard",
  "T-PLUS": "Plus",
  "T-MAX": "Max",
  "U-FREE": "Free",
  "U-STANDARD": "Standard",
  "U-PLUS": "Plus",
};

// 官网明确 U Plan 可用、且走对话接口的模型
const MODEL_DEFS = {
  "u2-flash": { name: "U2-Flash" },
  "u2-med": { name: "U2-Med" },
};


const LIMIT = { context: 131072, output: 16384 };

const cache = new Map(); // cookie -> { at, sub, key }
const TTL = 60_000;

function modelList() {
  return Object.fromEntries(
    Object.entries(MODEL_DEFS).map(([id, m]) => [
      id,
      {
        name: m.name,
        limit: LIMIT,
        tool_call: true,
        reasoning: false,
      },
    ]),
  );
}

async function aesHex(plain, ivText) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(AES_KEY),
    { name: "AES-CBC" },
    false,
    ["encrypt"],
  );
  const buf = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: enc.encode(ivText) },
    key,
    enc.encode(plain),
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readCookies(res) {
  const all = res.headers.getSetCookie?.() ?? [];
  if (all.length) return all.map((c) => c.split(";")[0].trim()).filter(Boolean).join("; ");
  const raw = res.headers.get("set-cookie");
  return raw ? raw.split(/,\s*(?=[^;=]+=)/).map((c) => c.split(";")[0].trim()).join("; ") : "";
}

async function passwordLogin(userName, password) {
  const ivRes = await fetch(`${SITE}/manager/user/getIv?userName=${encodeURIComponent(userName)}`);
  const ivJson = await ivRes.json().catch(() => null);
  const iv = String(ivJson?.result?.iv ?? "").slice(-16);
  if (iv.length !== 16) throw new Error("云知声没有返回 iv，登录失败");

  const res = await fetch(`${SITE}/manager/user/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userName, password: await aesHex(password, iv) }),
  });
  const json = await res.json().catch(() => null);
  if (String(json?.errorCode) !== "0") throw new Error(json?.errorMsg || "账号或密码错误");

  const cookie = readCookies(res);
  if (!cookie) throw new Error("登录成功，但没有拿到 Cookie");
  return cookie;
}

async function call(cookie, path) {
  const res = await fetch(SITE + path, {
    headers: { cookie, "content-type": "application/json" },
  });
  const json = await res.json().catch(() => null);
  return json ?? { errorCode: String(res.status), errorMsg: `HTTP ${res.status}` };
}

async function readSub(cookie) {
  const [u, t] = await Promise.all([
    call(cookie, "/manager/u-plan/subscription/current").catch(() => null),
    call(cookie, "/manager/token-plan/subscription/current").catch(() => null),
  ]);
  const ok = (r) => (String(r?.errorCode) === "0" && r.result ? r.result : null);
  const uPlan = ok(u);
  const tPlan = ok(t);
  const authLost =
    !uPlan &&
    !tPlan &&
    [u, t].some((r) => String(r?.errorCode) === "1" || String(r?.errorCode) === "521");
  return { uPlan, tPlan, authLost };
}

async function apiKeyOf(cookie, sub) {
  const sub_ = sub.tPlan || sub.uPlan;
  if (!sub_) return "";
  const k = String(sub_.apiKey ?? "").trim();
  if (k && !k.includes("*")) return k;

  const path = sub.tPlan ? "/manager/token-plan/api-key/reveal" : null;
  if (path) {
    const r = await call(cookie, path);
    const v = String(r?.result?.apiKey ?? r?.result ?? "").trim();
    if (!v.includes("*")) return v;
  }
  return "";
}

async function load(cookie, force) {
  const hit = cache.get(cookie);
  if (!force && hit && Date.now() - hit.at < TTL) return hit;
  const sub = await readSub(cookie);
  const key = sub.authLost ? "" : await apiKeyOf(cookie, sub).catch(() => "");
  const entry = { at: Date.now(), sub, key };
  cache.set(cookie, entry);
  return entry;
}

const trim = (n, d = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return "0";
  return v >= 100 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(d);
};

function windowOf({ name, remain, total, resetSecs, span, unit }) {
  if (total == null || Number(total) <= 0) return null;
  const used = Math.max(0, Number(total) - Number(remain ?? 0));
  const w = {
    name,
    used: (used / Number(total)) * 100,
    amount: used,
    limit: Number(total),
    unit,
    display: `${trim(remain ?? 0)} / ${trim(total)} ${unit}`,
    span,
  };
  if (typeof resetSecs === "number" && Number.isFinite(resetSecs) && resetSecs >= 0) {
    w.resetSecs = Math.round(resetSecs);
  }
  return w;
}

function planName(code) {
  if (!code) return "";
  return PLAN_NAMES[code] ?? String(code);
}

function uPlanUsage(p) {
  const windows = [];
  const h = Number(p.window5hResetInHours ?? 0);
  const m = Number(p.window5hResetInMinutes ?? 0);
  const d = Number(p.weeklyResetInDays ?? 0);
  const wh = Number(p.weeklyResetInHours ?? 0);

  const five = windowOf({
    name: "5 小时积分池",
    remain: p.window5hRemain,
    total: p.window5hLimit,
    resetSecs: (h || m) && h * 3600 + m * 60,
    span: 5 * 3600,
    unit: "积分",
  });
  if (five) windows.push(five);

  const week = windowOf({
    name: "每周积分池",
    remain: p.weeklyPointsRemain,
    total: p.weeklyPointsTotal,
    resetSecs: (d || wh) && d * 86400 + wh * 3600,
    span: 7 * 86400,
    unit: "积分",
  });
  if (week) windows.push(week);

  return {
    plan: planName(p.planCode),
    until: p.periodEnd,
    balance: Number.isFinite(Number(p.weeklyPointsRemain))
      ? `${trim(p.weeklyPointsRemain)} 积分`
      : undefined,
    windows,
  };
}

function tokenPlanUsage(p) {
  const span =
    p.periodStart && p.periodEnd
      ? Math.max(0, (Date.parse(p.periodEnd) - Date.parse(p.periodStart)) / 1000)
      : undefined;
  const w = windowOf({
    name: "本周期 Credits",
    remain: p.remainCredits,
    total: p.totalCredits,
    span,
    unit: "Credits",
  });
  if (w && p.periodEnd) w.resetsAt = p.periodEnd;
  return {
    plan: planName(p.planCode),
    until: p.periodEnd,
    balance: Number.isFinite(Number(p.remainCredits))
      ? `${trim(p.remainCredits)} Credits`
      : undefined,
    windows: w ? [w] : [],
  };
}

export default async () => ({
  config: async (cfg) => {
    cfg.provider ??= {};
    cfg.provider[PROVIDER] ??= {
      name: "云知声 U Plan",
      npm: "@ai-sdk/openai-compatible",
      api: API,
      models: modelList(),
    };
  },

  auth: {
    provider: PROVIDER,
    methods: [
      {
        type: "api",
        label: "云知声账号密码",
        prompts: [
          {
            type: "text",
            key: "userName",
            message: "手机号或账号",
            placeholder: "138…",
            validate: (v) => (v?.trim() ? undefined : "请填写手机号"),
          },
          { type: "password", key: "password", message: "密码" },
        ],
        async authorize(inputs) {
          try {
            const userName = String(inputs?.userName ?? "").trim();
            const cookie = await passwordLogin(userName, String(inputs?.password ?? ""));
            const r = await readSub(cookie);
            if (r.authLost) throw new Error("登录成功但读不到订阅，请稍后再试");
            return { type: "success", key: cookie, metadata: { email: userName } };
          } catch (e) {
            return { type: "failed", error: e?.message || "登录失败" };
          }
        },
      },
      {
        type: "oauth",
        label: "浏览器登录",
        async authorize() {
          return {
            url: `${SITE}/admin/subscript`,
            instructions:
              "浏览器里登录云知声。登录后按 F12 打开 Network，点任意 manager 开头的请求，复制请求头里的 cookie 粘贴到下面的输入框。",
            method: "code",
            async callback(code) {
              const cookie = String(code ?? "").trim();
              if (!cookie.includes("=")) {
                return { type: "failed", error: "这不是 Cookie，请复制完整的 cookie 请求头" };
              }
              try {
                const r = await readSub(cookie);
                if (r.authLost) throw new Error("这个 Cookie 已失效，请重新复制一次");
                if (!r.uPlan && !r.tPlan) throw new Error("这个账号没有 U Plan 或 Token Plan 订阅");
                return { type: "success", key: cookie };
              } catch (e) {
                return { type: "failed", error: e?.message || "Cookie 无效" };
              }
            },
          };
        },
      },
    ],

    async loader(getAuth) {
      const auth = await getAuth();
      if (auth?.type !== "api" || !auth.key) return {};
      return {
        baseURL: API,
        async fetch(input, init) {
          const entry = await load(auth.key).catch(() => null);
          const headers = new Headers(init?.headers);
          if (entry?.key) headers.set("authorization", `Bearer ${entry.key}`);
          headers.delete("cookie");
          return fetch(input, { ...init, headers });
        },
      };
    },

    async usage(getAuth) {
      const auth = await getAuth();
      if (auth?.type !== "api" || !auth.key) return { windows: [], error: "请先登录云知声" };

      const entry = await load(auth.key, true).catch(() => null);
      if (!entry) return { windows: [], error: "读取订阅失败，稍后再试" };
      if (entry.sub.authLost) {
        return { windows: [], error: "云知声登录已过期，请重新登录", signIn: "expired" };
      }

      const parts = [];
      if (entry.sub.uPlan) parts.push(uPlanUsage(entry.sub.uPlan));
      if (entry.sub.tPlan) parts.push(tokenPlanUsage(entry.sub.tPlan));
      if (!parts.length) return { windows: [], error: "这个账号没有 U Plan 或 Token Plan 订阅" };

      const head = parts[0];
      return {
        plan: parts.map((p) => p.plan).filter(Boolean).join(" · "),
        until: head.until,
        balance: parts.map((p) => p.balance).filter(Boolean).join(" · ") || undefined,
        windows: parts.flatMap((p) => p.windows),
      };
    },
  },

});
