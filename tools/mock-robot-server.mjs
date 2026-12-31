#!/usr/bin/env node
/**
 * Standalone Mock Physical Robot Controller (Zero-dependency Node WebSocket server).
 *
 * Run: `node tools/mock-robot-server.mjs`
 * Connects with `PhysicalRobotBridge` on `ws://localhost:8765`, negotiates
 * hardware capabilities (e.g. a physical OpenSCAD animatronic head without eyelids),
 * logs received calibrated servo angles, and returns safe neutral acknowledgment.
 */

import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.ROBOT_WS_PORT || 8765);

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ service: 'social-cortex-mock-robot', protocolVersion: 1 }));
});

function sendWsText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let payloadLen = buffer[offset + 1] & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLen;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i % 4];
      }
    }
    offset = cursor + payloadLen;
    if (opcode === 0x08) messages.push({ close: true });
    else if (opcode === 0x01) messages.push({ text: payload.toString('utf8') });
  }
  return { messages, remaining: buffer.subarray(offset) };
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'));

  console.log('[MockRobot] Controller connected.');
  let pending = Buffer.alloc(0);
  let poseCount = 0;

  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const { messages, remaining } = decodeWsFrames(pending);
    pending = remaining;

    for (const m of messages) {
      if (m.close) {
        socket.end();
        return;
      }
      try {
        const msg = JSON.parse(m.text);
        if (msg.type === 'controller.handshake') {
          // Advertise an OpenSCAD animatronic head WITHOUT eyelids to test capability negotiation
          sendWsText(socket, JSON.stringify({
            version: 1,
            type: 'robot.capabilities',
            model: 'openscad-animatronic-v1',
            capabilities: {
              headYaw: true,
              headPitch: true,
              headRoll: false,
              eyes: true,
              eyelids: false,
              eyebrows: true,
              mouth: true,
            },
          }));
        } else if (msg.type === 'robot.pose') {
          poseCount += 1;
          if (poseCount % 10 === 1) {
            console.log(`[MockRobot] seq=${msg.sequence} servos=${JSON.stringify(msg.servos)}`);
          }
        } else if (msg.type === 'robot.safe_neutral') {
          console.log(`[MockRobot] SAFE NEUTRAL applied (reason=${msg.reason})`);
        }
      } catch {
        // Ignore malformed packets
      }
    }
  });

  socket.on('close', () => {
    console.log('[MockRobot] Controller disconnected -> servos parked in safe neutral.');
  });
});

server.listen(PORT, () => {
  console.log(`[MockRobot] Physical Robot Simulator listening on ws://localhost:${PORT}`);
});
