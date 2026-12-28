const $ = (id) => document.getElementById(id);
const TOKEN_KEY = "bsr_admin_token";
let adminToken = localStorage.getItem(TOKEN_KEY) || "";
let pendingPackage = null;
let qrSessionKey = "";
let qrPollTimer = null;

function show(el, visible = true) {
  el.classList.toggle("hidden", !visible);
}

function notice(el, text, kind = "") {
  el.textContent = text || "";
  el.className = "notice" + (text ? " " + kind : " hidden");
}

async function api(path, options = {}, withAdmin = true) {
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body !== "string") {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }
  if (withAdmin && adminToken) headers.Authorization = `Bearer ${adminToken}`;
  const response = await fetch(path, { ...options, headers });
  let data = {};
  try { data = await response.json(); } catch {}
  if (response.status === 401 && withAdmin) {
    adminToken = "";
    localStorage.removeItem(TOKEN_KEY);
    await boot();
    throw new Error(data.error || "请先登录。");
  }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

async function boot() {
  show($("dashboard"), false);
  show($("setupCard"), false);
  show($("loginCard"), false);
  const status = await fetch("/api/setup/status").then((r) => r.json());
  if (!status.initialized) {
    show($("setupCard"), true);
    show($("setupTokenWrap"), !!status.setupTokenRequired);
    return;
  }
  if (!adminToken) {
    show($("loginCard"), true);
    return;
  }
  show($("dashboard"), true);
  await refreshStatus();
}

async function refreshTts() {
  try {
    const result = await api("/api/admin/tts");
    const config = result.config || {};
    $("ttsEnabled").checked = !!config.enabled;
    $("ttsAuto").checked = !!config.autoTts;
    $("ttsBaseUrl").value = config.baseUrl || "";
    $("ttsApiKey").value = "";
    $("ttsApiKey").placeholder = config.apiKeyConfigured ? "已配置，留空保持" : "输入 API Key";
    $("ttsModel").value = config.model || "";
    $("ttsVoice").value = config.voice || "";
    $("ttsFormat").value = config.format || "mp3";
    $("ttsProb").value = config.autoTtsProbability ?? 0.2;
    $("ttsMax").value = config.autoTtsMaxCount ?? 1;
  } catch (error) {
    notice($("ttsNotice"), error.message, "error");
  }
}

async function refreshStatus() {
  try {
    const status = await api("/api/admin/status");
    $("statCharacter").textContent = status.character ? (status.character.remark || status.character.name) : "未导入";
    $("statCards").textContent = String(status.cardCount || 0);
    $("statMessages").textContent = String(status.messageCount || 0);
    $("statWechat").textContent = status.wechat?.configured ? (status.wechat.running ? "已连接" : "已绑定") : "未绑定";
    $("mirrorToken").value = status.mirrorToken || "";
    $("relayBaseUrl").value = window.location.origin;
    await refreshTts();
    notice($("statusNotice"), "");
    if (status.wechat?.lastError) {
      notice($("wechatNotice"), status.wechat.lastError, "error");
    }
  } catch (error) {
    notice($("statusNotice"), error.message, "error");
  }
}

$("setupBtn").addEventListener("click", async () => {
  const password = $("setupPassword").value;
  const password2 = $("setupPassword2").value;
  if (password.length < 8) return notice($("setupNotice"), "管理密码至少需要 8 位。", "error");
  if (password !== password2) return notice($("setupNotice"), "两次密码不一致。", "error");
  try {
    const result = await api("/api/setup/init", {
      method: "POST",
      headers: { "X-Setup-Token": $("setupToken").value },
      body: { password, setupToken: $("setupToken").value },
    }, false);
    adminToken = result.adminToken;
    localStorage.setItem(TOKEN_KEY, adminToken);
    await boot();
  } catch (error) {
    notice($("setupNotice"), error.message, "error");
  }
});

$("loginBtn").addEventListener("click", async () => {
  try {
    const result = await api("/api/setup/login", {
      method: "POST",
      body: { password: $("loginPassword").value },
    }, false);
    adminToken = result.adminToken;
    localStorage.setItem(TOKEN_KEY, adminToken);
    await boot();
  } catch (error) {
    notice($("loginNotice"), error.message, "error");
  }
});

$("refreshBtn").addEventListener("click", refreshStatus);
$("logoutAdminBtn").addEventListener("click", async () => {
  adminToken = "";
  localStorage.removeItem(TOKEN_KEY);
  await boot();
});

$("backupFile").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    pendingPackage = JSON.parse(await file.text());
    const characters = Array.isArray(pendingPackage?.modules?.characters)
      ? pendingPackage.modules.characters
      : Array.isArray(pendingPackage?.characters) ? pendingPackage.characters : [];
    if (!characters.length) throw new Error("备份里没有找到角色。");
    const select = $("characterSelect");
    select.innerHTML = "";
    for (const character of characters) {
      const option = document.createElement("option");
      option.value = character.id;
      option.textContent = `${character.remark || character.name}（${character.id}）`;
      select.appendChild(option);
    }
    show($("characterSelectWrap"), true);
    notice($("importNotice"), `已读取备份：${file.name}，找到 ${characters.length} 个角色。`, "ok");
  } catch (error) {
    pendingPackage = null;
    show($("characterSelectWrap"), false);
    notice($("importNotice"), `读取失败：${error.message}`, "error");
  }
});

$("importBtn").addEventListener("click", async () => {
  if (!pendingPackage) return;
  const characterId = $("characterSelect").value;
  notice($("importNotice"), "正在导入并保存图片，请稍候……");
  $("importBtn").disabled = true;
  try {
    const result = await api("/api/admin/import", {
      method: "POST",
      body: {
        package: pendingPackage,
        characterId,
        includePublic: $("includePublic").checked,
      },
    });
    notice($("importNotice"), `导入完成：${result.character?.remark || result.character?.name}，${result.cardCount} 张字卡，${result.groupCount} 个卡组，${result.blobCount} 个图片媒体。`, "ok");
    await refreshStatus();
  } catch (error) {
    notice($("importNotice"), error.message, "error");
  } finally {
    $("importBtn").disabled = false;
  }
});

function stopQrPoll() {
  if (qrPollTimer) clearInterval(qrPollTimer);
  qrPollTimer = null;
}

$("qrBtn").addEventListener("click", async () => {
  stopQrPoll();
  notice($("wechatNotice"), "");
  notice($("qrStatus"), "正在生成二维码……");
  show($("qrResult"), true);
  show($("verifyWrap"), false);
  $("qrBtn").disabled = true;
  try {
    const result = await api("/api/admin/wechat/qr", { method: "POST" });
    qrSessionKey = result.sessionKey;
    $("qrImage").src = result.qrDataUrl;
    notice($("qrStatus"), "请用手机微信扫码，并在手机上确认绑定。");
    qrPollTimer = setInterval(pollQr, 1800);
  } catch (error) {
    notice($("wechatNotice"), error.message, "error");
    show($("qrResult"), false);
  } finally {
    $("qrBtn").disabled = false;
  }
});

async function pollQr() {
  if (!qrSessionKey) return;
  try {
    const result = await api(`/api/admin/wechat/qr/${encodeURIComponent(qrSessionKey)}`);
    if (result.status === "need_verifycode") {
      show($("verifyWrap"), true);
      notice($("qrStatus"), result.message || "请输入手机微信显示的数字验证码。");
      await refreshStatus();
      return;
    }
    if (result.status === "confirmed") {
      stopQrPoll();
      qrSessionKey = "";
      show($("verifyWrap"), false);
      notice($("qrStatus"), "微信 ClawBot 已连接。", "ok");
      await refreshStatus();
      return;
    }
    if (result.status === "expired" || result.status === "verify_code_blocked" || result.status === "binded_redirect" || result.status === "error") {
      stopQrPoll();
      qrSessionKey = "";
      notice($("wechatNotice"), result.message || "二维码已失效或绑定失败，请重新生成。", "error");
      show($("qrResult"), false);
      return;
    }
    if (result.message) notice($("qrStatus"), result.message);
  } catch (error) {
    notice($("wechatNotice"), error.message, "error");
  }
}

$("verifyBtn").addEventListener("click", async () => {
  if (!qrSessionKey) return;
  const code = $("verifyCode").value.trim();
  if (!code) return notice($("qrStatus"), "请输入验证码。", "error");
  try {
    await api(`/api/admin/wechat/qr/${encodeURIComponent(qrSessionKey)}/verify`, {
      method: "POST",
      body: { code },
    });
    notice($("qrStatus"), "验证码已提交，继续等待手机确认……", "ok");
  } catch (error) {
    notice($("qrStatus"), error.message, "error");
  }
});

$("wechatLogoutBtn").addEventListener("click", async () => {
  if (!confirm("确定解除当前微信绑定吗？解除后需要重新扫码。")) return;
  stopQrPoll();
  $("qrBtn").disabled = true;
  try {
    await api("/api/admin/wechat/logout", { method: "POST" });
    notice($("wechatNotice"), "已解除微信绑定。", "ok");
    await refreshStatus();
  } catch (error) {
    notice($("wechatNotice"), error.message, "error");
  } finally {
    $("qrBtn").disabled = false;
  }
});

async function copyText(id, messageTarget) {
  const input = $(id);
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
    notice($(messageTarget), "已复制。", "ok");
  } catch {
    document.execCommand("copy");
    notice($(messageTarget), "已复制。", "ok");
  }
}
$("copyBaseBtn").addEventListener("click", () => copyText("relayBaseUrl", "pairNotice"));
$("copyMirrorBtn").addEventListener("click", () => copyText("mirrorToken", "pairNotice"));

$("ttsSaveBtn").addEventListener("click", async () => {
  $("ttsSaveBtn").disabled = true;
  notice($("ttsNotice"), "正在保存 TTS 配置……");
  try {
    const result = await api("/api/admin/tts", {
      method: "PUT",
      body: {
        enabled: $("ttsEnabled").checked,
        autoTts: $("ttsAuto").checked,
        baseUrl: $("ttsBaseUrl").value.trim(),
        apiKey: $("ttsApiKey").value.trim() || "***",
        model: $("ttsModel").value.trim() || "gpt-4o-mini-tts",
        voice: $("ttsVoice").value.trim() || "alloy",
        format: $("ttsFormat").value.trim() || "mp3",
        autoTtsProbability: Number($("ttsProb").value || 0.2),
        autoTtsMaxCount: Number($("ttsMax").value || 1),
      },
    });
    notice($("ttsNotice"), result.config?.apiKeyConfigured ? "TTS 配置已保存。" : "TTS 配置已保存，但还没有 API Key。", "ok");
    await refreshTts();
  } catch (error) {
    notice($("ttsNotice"), error.message, "error");
  } finally {
    $("ttsSaveBtn").disabled = false;
  }
});

$("ttsTestBtn").addEventListener("click", async () => {
  $("ttsTestBtn").disabled = true;
  notice($("ttsNotice"), "正在测试语音合成……");
  try {
    const result = await api("/api/admin/tts/test", {
      method: "POST",
      body: { text: "你好，这是泡泡信号的语音测试。" },
    });
    notice($("ttsNotice"), `语音合成成功：${result.bytes} 字节，${result.mime}`, "ok");
  } catch (error) {
    notice($("ttsNotice"), error.message, "error");
  } finally {
    $("ttsTestBtn").disabled = false;
  }
});

$("testBtn").addEventListener("click", async () => {
  const text = $("testText").value.trim();
  if (!text) return notice($("testNotice"), "先输入测试消息。", "error");
  $("testBtn").disabled = true;
  notice($("testNotice"), "正在运行回复引擎……");
  try {
    const result = await api("/api/admin/test-reply", { method: "POST", body: { text } });
    $("testMessages").innerHTML = "";
    for (const message of result.messages || []) {
      const row = document.createElement("div");
      row.className = "message";
      row.textContent = message.kind === "media_group" ? "[图片/表情包]" : (message.content || `[${message.kind}]`);
      $("testMessages").appendChild(row);
    }
    notice($("testNotice"), `生成 ${result.messages?.length || 0} 条回复。`, "ok");
    await refreshStatus();
  } catch (error) {
    notice($("testNotice"), error.message, "error");
  } finally {
    $("testBtn").disabled = false;
  }
});

boot().catch((error) => {
  console.error(error);
  notice($("setupNotice"), error.message, "error");
});
