/*
SHADOWCHAT SERVER — UPDATED STABLE RELAY
For Render / Node 18+
====================================================== */

const WebSocket = require("ws");
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 10000;
let totalMessagesRelayed = 0;
const publicFiles = new Set(["index.html", "style.css", "app.js", "background.mp4", "logo.gif"]);
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mp4": "video/mp4",
  ".gif": "image/gif"
};

const server = http.createServer((req, res) => {
if (req.method !== "GET" && req.method !== "HEAD") {
  res.writeHead(405, { Allow: "GET, HEAD" });
  res.end();
  return;
}

let pathname;
try {
  pathname = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname);
} catch {
  res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Invalid request path");
  return;
}

const requestedFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
if (requestedFile.includes("\0") || !publicFiles.has(requestedFile)) {
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
  return;
}

const filePath = path.join(__dirname, requestedFile);
fs.stat(filePath, (statError, fileInfo) => {
  if (statError || !fileInfo.isFile()) {
    res.writeHead(statError && statError.code === "ENOENT" ? 404 : 500, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end(statError && statError.code === "ENOENT" ? "Not found" : "Could not read requested file");
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentTypes[path.extname(filePath)] || "application/octet-stream",
    "Content-Length": fileInfo.size,
    "Cache-Control": requestedFile === "background.mp4" || requestedFile === "logo.gif"
      ? "public, max-age=3600"
      : "no-cache",
    "X-Content-Type-Options": "nosniff"
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }

  const fileStream = fs.createReadStream(filePath);
  fileStream.on("error", (error) => {
    console.error("Static file read failed:", error);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Could not read requested file");
    } else {
      res.destroy(error);
    }
  });
  fileStream.pipe(res);
});
});
const wss = new WebSocket.Server({ server });

const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.isAlive === false) {
      client.terminate();
      return;
    }
    client.isAlive = false;
    client.ping();
  });
}, 30000);
heartbeatTimer.unref();
wss.on("close", () => clearInterval(heartbeatTimer));

/* ================= STATE ================= */

const users = new Map();
// userId -> { socket, name }

const sessions = new Map();
// sessionId -> { users: [id1,id2] }

const activeCalls = new Map();
// sessionId -> { callerId, calleeId, callType, status }

const groups = new Map();
// groupId -> { owner, members: [] }

const randomQueue = [];
const blockedUsers = new Map();
const rateLimits = new Map();

/* ================= UTIL ================= */

function generateSessionId() {
return (
"S-" +
Math.random().toString(36).substring(2, 6).toUpperCase() +
"-" +
Math.random().toString(36).substring(2, 6).toUpperCase()
);
}

function safeSend(ws, data) {
if (ws && ws.readyState === WebSocket.OPEN) {
ws.send(JSON.stringify(data));
}
}

function broadcastToSession(sessionId, payload) {
const session = sessions.get(sessionId);
if (!session) return;

session.users.forEach((uid) => {
const user = users.get(uid);
if (user) safeSend(user.socket, payload);
});
}

function broadcastRandomCount() {
const count = randomQueue.filter((userId) => users.has(userId)).length;
users.forEach((user) => safeSend(user.socket, { type: "random-count", count }));
}

function broadcastRelayStats() {
const stats = {
  type: "relay-stats",
  activeUsers: users.size,
  totalMessages: totalMessagesRelayed,
  uptimeSeconds: Math.floor(process.uptime())
};
users.forEach((user) => safeSend(user.socket, stats));
}

const relayStatsTimer = setInterval(broadcastRelayStats, 15000);
relayStatsTimer.unref();

function removeFromRandomQueue(userId) {
const index = randomQueue.indexOf(userId);
if (index === -1) return false;
randomQueue.splice(index, 1);
return true;
}

function isBlocked(userId, targetId) {
return Boolean(blockedUsers.get(userId)?.has(targetId) || blockedUsers.get(targetId)?.has(userId));
}

function isSessionSocket(session, userId, socket) {
return Boolean(session && session.users.includes(userId) && session.members?.get(userId) === socket);
}

function allowAction(userId, action, limit, windowMs) {
const now = Date.now();
const key = `${userId}:${action}`;
const recent = (rateLimits.get(key) || []).filter((time) => now - time < windowMs);
if (recent.length >= limit) {
rateLimits.set(key, recent);
return false;
}
recent.push(now);
rateLimits.set(key, recent);
return true;
}

function matchRandomQueue() {
for (let firstIndex = 0; firstIndex < randomQueue.length; firstIndex += 1) {
  const firstId = randomQueue[firstIndex];
  if (!users.has(firstId)) {
    randomQueue.splice(firstIndex, 1);
    firstIndex -= 1;
    continue;
  }
  for (let secondIndex = firstIndex + 1; secondIndex < randomQueue.length; secondIndex += 1) {
    const secondId = randomQueue[secondIndex];
    if (!users.has(secondId)) {
      randomQueue.splice(secondIndex, 1);
      secondIndex -= 1;
      continue;
    }
    if (isBlocked(firstId, secondId)) continue;

    randomQueue.splice(secondIndex, 1);
    randomQueue.splice(firstIndex, 1);
    const sessionId = generateSessionId();
    const firstUser = users.get(firstId);
    const secondUser = users.get(secondId);
    sessions.set(sessionId, {
      users: [firstId, secondId],
      members: new Map([[firstId, firstUser.socket], [secondId, secondUser.socket]]),
      random: true
    });
    safeSend(firstUser.socket, {
      type: "chat-start",
      sessionId,
      peerId: secondId,
      peerName: secondUser.name || "User",
      peerAvatar: secondUser.avatar,
      isRandom: true
    });
    safeSend(secondUser.socket, {
      type: "chat-start",
      sessionId,
      peerId: firstId,
      peerName: firstUser.name || "User",
      peerAvatar: firstUser.avatar,
      isRandom: true
    });
    firstIndex -= 1;
    break;
  }
}
broadcastRandomCount();
}

/* ================= CONNECTION ================= */

wss.on("connection", (ws) => {
console.log("New connection");

let currentUserId = null;
ws.isAlive = true;
ws.on("pong", () => {
  ws.isAlive = true;
});

ws.on("message", (message) => {
let data;
try {
data = JSON.parse(message);
} catch {
return;
}

switch (data.type) {

  /* ========== HELLO REGISTER ========== */
  case "hello": {
    const { userId, name, avatar } = data;
    if (!userId) return;

    const previousUser = users.get(userId);
    if (previousUser && previousUser.socket !== ws) {
      safeSend(previousUser.socket, { type: "suspicious-login" });
    }
    currentUserId = userId;
    users.set(userId, {
      socket: ws,
      name: name || "User",
      avatar: avatar || null
    });

    safeSend(ws, { type: "hello-ack", ok: true });
    broadcastRandomCount();
    broadcastRelayStats();
    console.log("Registered:", userId);
    break;
  }

  case "random-join": {
    const { userId } = data;
    if (!currentUserId || userId !== currentUserId || users.get(userId)?.socket !== ws) return;
    if (!allowAction(userId, "random-join", 10, 60_000)) {
      safeSend(ws, { type: "random-unavailable", message: "Too many search attempts. Please wait a minute and try again." });
      return;
    }
    const activeRandom = Array.from(sessions.values()).some((session) => session.random && session.users.includes(userId));
    if (activeRandom) return;
    if (!randomQueue.includes(userId)) randomQueue.push(userId);
    safeSend(ws, { type: "random-queued", message: "Searching for another opted-in user…" });
    matchRandomQueue();
    break;
  }

  case "random-cancel": {
    const { userId } = data;
    if (!currentUserId || userId !== currentUserId || users.get(userId)?.socket !== ws) return;
    if (removeFromRandomQueue(userId)) {
      safeSend(ws, { type: "random-cancelled" });
      broadcastRandomCount();
    }
    break;
  }

  case "random-next": {
    const { userId } = data;
    if (!currentUserId || userId !== currentUserId || users.get(userId)?.socket !== ws) return;
    if (!allowAction(userId, "random-next", 10, 60_000)) {
      safeSend(ws, { type: "random-unavailable", message: "Too many skip attempts. Please wait a minute and try again." });
      return;
    }
    for (const [sessionId, session] of sessions.entries()) {
      if (!session.random || !session.users.includes(userId)) continue;
      const peerId = session.users.find((id) => id !== userId);
      sessions.delete(sessionId);
      activeCalls.delete(sessionId);
      safeSend(ws, { type: "session-ended", sessionId });
      if (peerId && users.has(peerId)) safeSend(users.get(peerId).socket, { type: "random-peer-left", sessionId });
      break;
    }
    if (!randomQueue.includes(userId)) randomQueue.push(userId);
    safeSend(ws, { type: "random-queued", message: "Finding your next match…" });
    matchRandomQueue();
    break;
  }

  /* ========== REQUEST CHAT ========== */
  case "request-chat": {
    const { fromId, toId } = data;
    if (!currentUserId || fromId !== currentUserId || users.get(fromId)?.socket !== ws) return;
    if (!allowAction(fromId, `request-chat:${toId}`, 3, 60_000)) {
      safeSend(ws, { type: "request-failed", reason: "Repeated requests to the same user are limited. Try again later." });
      return;
    }
    if (!allowAction(fromId, "request-chat", 8, 60_000)) {
      safeSend(ws, { type: "request-failed", reason: "Too many connection requests. Please wait before trying again." });
      return;
    }
    if (isBlocked(fromId, toId)) {
      safeSend(ws, { type: "request-failed", reason: "This user is unavailable." });
      return;
    }
    const target = users.get(toId);

    if (!target) {
      safeSend(ws, {
        type: "request-failed",
        reason: "User not online",
      });
      return;
    }

    safeSend(target.socket, {
      type: "incoming-request",
      fromId,
      fromName: users.get(fromId)?.name || "User",
      fromAvatar: users.get(fromId)?.avatar
    });

    break;
  }

  case "block-user": {
    const { userId, targetId } = data;
    if (!currentUserId || userId !== currentUserId || users.get(userId)?.socket !== ws || !targetId || targetId === userId) return;
    if (!blockedUsers.has(userId)) blockedUsers.set(userId, new Set());
    blockedUsers.get(userId).add(targetId);
    for (const [sessionId, session] of sessions.entries()) {
      if (!session.users.includes(userId) || !session.users.includes(targetId)) continue;
      sessions.delete(sessionId);
      activeCalls.delete(sessionId);
      safeSend(ws, { type: "session-ended", sessionId });
      const target = users.get(targetId);
      if (target) safeSend(target.socket, { type: "session-ended", sessionId });
    }
    safeSend(ws, { type: "user-blocked", targetId });
    break;
  }

  case "report-user": {
    const { userId, targetId, reason } = data;
    if (!currentUserId || userId !== currentUserId || users.get(userId)?.socket !== ws || !targetId || targetId === userId) return;
    if (!allowAction(userId, "report-user", 10, 24 * 60 * 60 * 1000)) {
      safeSend(ws, { type: "error", message: "Report limit reached. Try again later." });
      return;
    }
    console.warn("Safety report received:", { reporterId: userId, targetId, reason: String(reason || "").slice(0, 300) });
    safeSend(ws, { type: "user-reported", targetId });
    break;
  }

  /* ========== RESPONSE CHAT ========== */
  case "response-chat": {
    const { fromId, toId, accept } = data;
    if (!currentUserId || fromId !== currentUserId || users.get(fromId)?.socket !== ws) return;
    if (accept && isBlocked(fromId, toId)) {
      safeSend(ws, { type: "request-failed", reason: "This user is unavailable." });
      return;
    }

    if (!accept) {
      // Handle Rejection
      const requester = users.get(toId);
      if (requester) {
        safeSend(requester.socket, {
          type: "request-rejected",
          fromId,
          fromName: users.get(fromId)?.name || "User",
          fromAvatar: users.get(fromId)?.avatar
        });
      }
      return;
    }

    const sessionId = generateSessionId();

    const userA = users.get(fromId);
    const userB = users.get(toId);
    if (!userA || !userB) {
      safeSend(ws, { type: "request-failed", reason: "A chat participant is no longer online." });
      return;
    }

    sessions.set(sessionId, {
      users: [fromId, toId],
      members: new Map([[fromId, userA.socket], [toId, userB.socket]])
    });

    if (userA)
      safeSend(userA.socket, {
        type: "chat-start",
        sessionId,
        peerId: toId,
        peerName: users.get(toId)?.name || "User",
        peerAvatar: users.get(toId)?.avatar
      });

    if (userB)
      safeSend(userB.socket, {
        type: "chat-start",
        sessionId,
        peerId: fromId,
        peerName: users.get(fromId)?.name || "User",
        peerAvatar: users.get(fromId)?.avatar
      });

    console.log("Session started:", sessionId);
    break;
  }

  /* ========== WEBRTC SIGNALING (VIDEO/AUDIO) ========== */
  case "signal": {
    const { sessionId, toId, signalData } = data;
    const target = users.get(toId);
    const session = sessions.get(sessionId);
    const call = activeCalls.get(sessionId);
    const isSessionPeer = Boolean(
      currentUserId &&
      users.get(currentUserId)?.socket === ws &&
      session &&
      target &&
      isSessionSocket(session, currentUserId, ws) &&
      isSessionSocket(session, toId, target.socket) &&
      !isBlocked(currentUserId, toId)
    );
    const allowedSignalTypes = new Set(["offer", "answer", "candidate", "call-ended"]);
    if (!isSessionPeer || !signalData || !allowedSignalTypes.has(signalData.type) || !target) return;

    if (signalData.type === "call-ended") {
      const peerId = call && (call.callerId === currentUserId
        ? call.calleeId
        : call.calleeId === currentUserId
          ? call.callerId
          : null);
      if (peerId === toId) {
        activeCalls.delete(sessionId);
        safeSend(target.socket, { type: "signal", sessionId, fromId: currentUserId, signalData });
      }
      return;
    }

    if (
      !call ||
      call.status !== "accepted" ||
      !(
        (call.callerId === currentUserId && call.calleeId === toId) ||
        (call.calleeId === currentUserId && call.callerId === toId)
      )
    ) return;
    if (signalData.type === "offer" && (call.callerId !== currentUserId || signalData.callType !== call.callType)) return;
    if (signalData.type === "answer" && call.calleeId !== currentUserId) return;

    if (target) {
      safeSend(target.socket, {
        type: "signal",
        sessionId,
        fromId: currentUserId,
        signalData,
      });
    }
    break;
  }

  /* ========== REACTIONS ========== */
  case "reaction": {
    const { sessionId, msgId, reaction, fromId } = data;
    if (!sessions.has(sessionId)) return;
    broadcastToSession(sessionId, { type: "reaction", msgId, reaction, fromId });
    break;
  }
  
  case "group-reaction": {
    const { groupId, msgId, reaction, fromId } = data;
    const group = groups.get(groupId);
    if (!group) return;
    const payload = { type: "reaction", msgId, reaction, fromId, groupId };
    group.members.forEach(uid => {
      if (uid !== fromId) {
        const u = users.get(uid);
        if (u) safeSend(u.socket, payload);
      }
    });
    break;
  }

  /* ========== TYPING INDICATOR ========== */
  case "typing": {
    const { sessionId, fromId, isTyping } = data;
    if (!sessions.has(sessionId)) return;

    broadcastToSession(sessionId, {
      type: "typing",
      fromId,
      isTyping
    });
    break;
  }

  /* ========== ADVANCED CALL SIGNALING ========== */
  case "call-request": {
    const { sessionId, toId, callType } = data;
    const target = users.get(toId);
    const session = sessions.get(sessionId);
    if (
      !currentUserId ||
      users.get(currentUserId)?.socket !== ws ||
      !session ||
      !isSessionSocket(session, currentUserId, ws) ||
      !isSessionSocket(session, toId, target?.socket) ||
      toId === currentUserId ||
      !target ||
      isBlocked(currentUserId, toId) ||
      !["audio", "video", "screen"].includes(callType)
    ) return;
    if (!allowAction(currentUserId, "call-request", 5, 60_000)) {
      safeSend(ws, { type: "call-response", sessionId, accepted: false, reason: "Too many call requests. Please wait before trying again." });
      return;
    }
    if (activeCalls.has(sessionId)) {
      safeSend(ws, { type: "call-response", sessionId, accepted: false, reason: "This session is already handling a call." });
      return;
    }
    activeCalls.set(sessionId, { callerId: currentUserId, calleeId: toId, callType, status: "ringing" });
    safeSend(target.socket, {
      type: "call-request",
      sessionId,
      fromId: currentUserId,
      fromName: users.get(currentUserId)?.name || "Anonymous",
      fromAvatar: users.get(currentUserId)?.avatar || null,
      callType
    });
    break;
  }
  case "call-cancel": {
    const { sessionId } = data;
    const call = activeCalls.get(sessionId);
    const session = sessions.get(sessionId);
    if (
      !currentUserId ||
      users.get(currentUserId)?.socket !== ws ||
      !session ||
      !call ||
      call.status !== "ringing" ||
      call.callerId !== currentUserId ||
      !isSessionSocket(session, currentUserId, ws)
    ) return;
    const target = users.get(call.calleeId);
    if (!target || !isSessionSocket(session, call.calleeId, target.socket)) return;
    activeCalls.delete(sessionId);
    safeSend(target.socket, { type: "call-cancelled", sessionId, fromId: currentUserId });
    break;
  }
  case "call-response": {
    const { sessionId, toId, accept } = data;
    const call = activeCalls.get(sessionId);
    const session = sessions.get(sessionId);
    const target = users.get(toId);
    if (
      !currentUserId ||
      users.get(currentUserId)?.socket !== ws ||
      !session ||
      !call ||
      call.status !== "ringing" ||
      call.calleeId !== currentUserId ||
      call.callerId !== toId ||
      !isSessionSocket(session, currentUserId, ws) ||
      !isSessionSocket(session, toId, target?.socket) ||
      !target
    ) return;
    if (accept === true) {
      call.status = "accepted";
      safeSend(target.socket, { type: "call-response", sessionId, fromId: currentUserId, accepted: true, callType: call.callType });
    } else {
      activeCalls.delete(sessionId);
      safeSend(target.socket, { type: "call-response", sessionId, fromId: currentUserId, accepted: false, reason: "Call declined." });
    }
    break;
  }

  /* ========== MESSAGE ACK (SEEN STATUS) ========== */
  case "message-ack": {
    const { toId, messageId, status } = data;
    const target = users.get(toId);
    if (target) {
      safeSend(target.socket, { type: "message-ack", fromId: currentUserId, messageId, status });
    }
    break;
  }

  /* ========== KEY EXCHANGE (E2EE) ========== */
  case "key-exchange": {
    const { toId, keyData } = data;
    const target = users.get(toId);
    if (target) {
      safeSend(target.socket, {
        type: "key-exchange",
        fromId: currentUserId,
        keyData
      });
    }
    break;
  }

  /* ========== MESSAGE RELAY ========== */
  case "message": {
    const { sessionId, fromId, text, selfDestruct, expiresAt } = data;
    const msgId = data.msgId || Date.now();

    if (!sessions.has(sessionId) || !currentUserId || fromId !== currentUserId || users.get(fromId)?.socket !== ws || !sessions.get(sessionId).users.includes(fromId)) return;
    if (!allowAction(fromId, "message", 100, 10_000)) {
      safeSend(ws, { type: "error", message: "Message rate limit reached. Please slow down." });
      return;
    }

    const payload = {
      type: "message",
      sessionId,
      msgId: msgId, // Use the generated ID
      from: fromId,
      fromName: users.get(fromId)?.name || "Unknown",
      fromAvatar: users.get(fromId)?.avatar,
      text,
      timestamp: msgId,
      selfDestruct,
      expiresAt: Number(expiresAt || 0)
    };

    broadcastToSession(sessionId, payload);
    totalMessagesRelayed += 1;
    broadcastRelayStats();

    // Self destruct timer (server side sync)
    const delay = expiresAt ? Number(expiresAt) - Date.now() : Number(selfDestruct || 0);
    if (delay > 0) {
      setTimeout(() => {
        broadcastToSession(sessionId, {
          type: "delete-message",
          id: msgId,
        });
      }, delay);
    }

    break;
  }

  /* ========== EDIT MESSAGE ========== */
  case "edit-message": {
    const { sessionId, messageId, newText, fromId } = data;
    
    if (!sessions.has(sessionId)) return;

    broadcastToSession(sessionId, {
      type: "edit-message",
      id: messageId,
      fromId,
      newText,
    });

    break;
  }

  case "delete-message": {
    const { sessionId, id } = data;
    broadcastToSession(sessionId, {
      type: "delete-message",
      id,
    });

    break;
  }

  /* ========== END SESSION ========== */
  case "end-session": {
    const { sessionId } = data;
    const session = sessions.get(sessionId);
    if (!currentUserId || users.get(currentUserId)?.socket !== ws || !isSessionSocket(session, currentUserId, ws)) return;

    broadcastToSession(sessionId, {
      type: "session-ended",
      sessionId,
    });

    sessions.delete(sessionId);
    activeCalls.delete(sessionId);
    console.log("Session ended:", sessionId);
    break;
  }

  /* ========== GROUP CHAT ========== */
  case "create-group": {
    const { fromId, groupName } = data;
    const groupId = "G-" + Math.random().toString(36).substring(2, 8).toUpperCase();

    groups.set(groupId, {
      name: groupName || "Group Chat",
      members: [fromId],
      owner: fromId
    });

    safeSend(ws, {
      type: "group-created",
      groupId,
      groupName: groupName || "Group Chat"
    });
    console.log("Group created:", groupId);
    break;
  }

  case "join-group": {
    const { fromId, groupId } = data;
    const group = groups.get(groupId);
    
    if (!group) {
      safeSend(ws, { type: "error", message: "Group not found" });
      return;
    }
    
    // If already a member, just sync
    if (group.members.includes(fromId)) {
      safeSend(ws, {
        type: "group-joined",
        groupId,
        groupName: group.name,
        members: group.members
      });
      return;
    }

    // Auto-join: Add to members directly
    group.members.push(fromId);

    // Notify Requester (Success)
    safeSend(ws, {
      type: "group-joined",
      groupId,
      groupName: group.name,
      members: group.members
    });

    // Notify Others in the group
    group.members.forEach(uid => {
      if (uid !== fromId) {
        const u = users.get(uid);
        if (u) safeSend(u.socket, { 
          type: "group-user-joined", 
          groupId,
          userId: fromId, 
          userName: users.get(fromId)?.name,
          userAvatar: users.get(fromId)?.avatar,
          memberCount: group.members.length
        });
      }
    });
    break;
  }

  case "group-message": {
    const { groupId, fromId, text, selfDestruct, expiresAt, msgId } = data;
    const group = groups.get(groupId);
    if (!group || !currentUserId || fromId !== currentUserId || users.get(fromId)?.socket !== ws || !group.members.includes(fromId)) return;
    if (!allowAction(fromId, "message", 100, 10_000)) {
      safeSend(ws, { type: "error", message: "Message rate limit reached. Please slow down." });
      return;
    }

    const payload = {
      type: "group-message",
      groupId,
      from: fromId,
      fromName: users.get(fromId)?.name || "Unknown",
      fromAvatar: users.get(fromId)?.avatar,
      text,
      timestamp: msgId || Date.now(),
      msgId: msgId || Date.now(),
      selfDestruct,
      expiresAt: Number(expiresAt || 0)
    };

    group.members.forEach(uid => {
      if (uid !== fromId) {
        const u = users.get(uid);
        if (u) safeSend(u.socket, payload);
      }
    });
    totalMessagesRelayed += 1;
    broadcastRelayStats();
    const delay = expiresAt ? Number(expiresAt) - Date.now() : Number(selfDestruct || 0);
    if (delay > 0) {
      setTimeout(() => {
        group.members.forEach(uid => {
          const user = users.get(uid);
          if (user) safeSend(user.socket, { type: "delete-message", id: payload.msgId });
        });
      }, delay);
    }
    break;
  }

  case "group-invite": {
    const { fromId, targetId, groupId, groupName, inviteId } = data;
    const group = groups.get(groupId);
    if (!currentUserId || fromId !== currentUserId || users.get(fromId)?.socket !== ws || !group || !group.members.includes(fromId)) return;
    if (!allowAction(fromId, "group-invite", 10, 60_000)) {
      safeSend(ws, { type: "error", message: "Too many group invitations. Please wait before trying again." });
      return;
    }
    if (isBlocked(fromId, targetId)) {
      safeSend(ws, { type: "error", message: "This user is unavailable." });
      return;
    }
    const target = users.get(targetId);
    if (!target) {
      safeSend(ws, { type: "error", message: "User is not online." });
      return;
    }
    safeSend(target.socket, {
      type: "group-invitation",
      fromId,
      fromName: users.get(fromId)?.name || "User",
      groupId,
      groupName: groupName || group.name,
      inviteId
    });
    safeSend(ws, { type: "group-invite-sent", targetId });
    break;
  }

}
});

/* ========== DISCONNECT CLEANUP ========== */
ws.on("close", () => {
if (currentUserId) {
const user = users.get(currentUserId);

  // Fix: Only delete if the closing socket is the current active one
  // This prevents deleting the user if they quickly reconnected (page refresh)
  if (user && user.socket === ws) {
    users.delete(currentUserId);
    removeFromRandomQueue(currentUserId);

    // Remove from sessions (P2P only)
    for (const [sid, session] of sessions.entries()) {
      if (session.users.includes(currentUserId)) {
        if (session.random) {
          const peerId = session.users.find((id) => id !== currentUserId);
          const peer = peerId && users.get(peerId);
          if (peer) safeSend(peer.socket, { type: "random-peer-left", sessionId: sid });
        } else {
          broadcastToSession(sid, { type: "session-ended", sessionId: sid });
        }
        sessions.delete(sid);
        activeCalls.delete(sid);
      }
    }
    broadcastRandomCount();
    broadcastRelayStats();
    console.log("Disconnected:", currentUserId);
  }
}
});
});

/* ================= START ================= */

server.listen(PORT, () => {
console.log("ShadowChat Relay running on port", PORT);
});



