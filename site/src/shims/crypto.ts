interface HashInstance {
  update(data: string | Uint8Array): HashInstance;
  digest(encoding?: 'hex'): string;
}

function fnv1aHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (ch * 31), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (ch + (i << 3)), 0x27d4eb2f) >>> 0;
  }
  const part = (n: number) => n.toString(16).padStart(8, '0');
  return `${part(h1)}${part(h2)}${part(h3)}${part(h4)}${part(h1 ^ h3)}${part(h2 ^ h4)}${part(h1 ^ h2)}${part(h3 ^ h4)}`;
}

export function createHash(_algorithm: string): HashInstance {
  let buffer = '';
  const instance: HashInstance = {
    update(data: string | Uint8Array): HashInstance {
      if (typeof data === 'string') {
        buffer += data;
      } else {
        buffer += new TextDecoder().decode(data);
      }
      return instance;
    },
    digest(_encoding?: 'hex'): string {
      return fnv1aHex64(buffer);
    },
  };
  return instance;
}

export function randomBytes(size: number): Uint8Array & { toString(encoding?: string): string } {
  const bytes = new Uint8Array(Math.max(0, size));
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const enhanced = bytes as Uint8Array & { toString(encoding?: string): string };
  enhanced.toString = (encoding?: string) => {
    if (encoding === 'hex') {
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return new TextDecoder().decode(bytes);
  };
  return enhanced;
}

export function randomUUID(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const hex = randomBytes(16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const cryptoShim = {
  createHash,
  randomBytes,
  randomUUID,
};

export default cryptoShim;
