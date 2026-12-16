"use strict";

// Jest's jsdom environment omits the Fetch globals that Node 22 provides.
// undici reads these from globalThis while it loads.
const { Blob } = require("node:buffer");
const { TextDecoder, TextEncoder } = require("node:util");
const { ReadableStream, TransformStream, WritableStream } = require("node:stream/web");
const { MessageChannel, MessagePort, BroadcastChannel } = require("node:worker_threads");

Object.assign(globalThis, {
  Blob,
  TextDecoder,
  TextEncoder,
  ReadableStream,
  TransformStream,
  WritableStream,
  MessageChannel,
  MessagePort,
  BroadcastChannel
});

const { fetch, Headers, Request, Response } = require("undici");

if (typeof globalThis.Response === "undefined") {
  Object.assign(globalThis, { fetch, Headers, Request, Response });
}
