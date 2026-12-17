(function (root) {
  var HEADER = [0, 1, 0, 0, 0, 255, 255, 255, 255, 1, 0, 0, 0, 0, 0, 0, 0, 6, 1, 0, 0, 0];
  var KEY = "UKu52ePUBwetZ9wNX88o54dnfKRu0T1l";

  function cryptoJs() {
    if (!root.CryptoJS) throw new Error("The save decoder library did not load");
    return root.CryptoJS;
  }

  function decode(bytes) {
    var i;
    if (!(bytes instanceof Uint8Array) || bytes.length < HEADER.length + 3) {
      throw new Error("File is too short to be a Silksong save");
    }
    for (i = 0; i < HEADER.length; i++) {
      if (bytes[i] !== HEADER[i]) throw new Error("File does not have a supported Silksong save header");
    }

    var offset = HEADER.length, length = 0, shift = 0, value;
    for (i = 0; i < 5; i++) {
      if (offset >= bytes.length - 1) throw new Error("Save file has an incomplete serialized header");
      value = bytes[offset++];
      length |= (value & 127) << shift;
      if (!(value & 128)) break;
      shift += 7;
    }
    if (value & 128 || length < 1 || offset + length !== bytes.length - 1 || bytes[bytes.length - 1] !== 11) {
      throw new Error("Save file has an invalid serialized payload length");
    }

    var encoded = "";
    for (i = offset; i < offset + length; i++) {
      if (bytes[i] > 127) throw new Error("Save payload is not valid base64 text");
      encoded += String.fromCharCode(bytes[i]);
    }
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new Error("Save payload is not valid base64");
    }

    var C = cryptoJs();
    var cipher = C.enc.Base64.parse(encoded);
    if (!cipher.sigBytes || cipher.sigBytes % 16) throw new Error("Encrypted save data has an invalid block length");
    var params = C.lib.CipherParams.create({ ciphertext: cipher });
    var plaintext = C.AES.decrypt(params, C.enc.Utf8.parse(KEY), {
      mode: C.mode.ECB,
      padding: C.pad.Pkcs7,
    }).toString(C.enc.Utf8);
    if (!plaintext) throw new Error("Could not decrypt save data");
    JSON.parse(plaintext);
    return plaintext;
  }

  function encode(plaintext) {
    var C = cryptoJs(), encrypted;
    JSON.parse(plaintext);
    encrypted = C.AES.encrypt(plaintext, C.enc.Utf8.parse(KEY), {
      mode: C.mode.ECB,
      padding: C.pad.Pkcs7,
    }).ciphertext.toString(C.enc.Base64);

    var payload = new Uint8Array(encrypted.length);
    for (var i = 0; i < encrypted.length; i++) payload[i] = encrypted.charCodeAt(i);
    var length = payload.length, lengthBytes = [];
    do {
      var part = length & 127;
      length >>>= 7;
      lengthBytes.push(length ? part | 128 : part);
    } while (length);

    var result = new Uint8Array(HEADER.length + lengthBytes.length + payload.length + 1);
    result.set(HEADER);
    result.set(lengthBytes, HEADER.length);
    result.set(payload, HEADER.length + lengthBytes.length);
    result[result.length - 1] = 11;
    return result;
  }

  root.hksSaveCodec = { decode: decode, encode: encode };
})(typeof window !== "undefined" ? window : globalThis);
