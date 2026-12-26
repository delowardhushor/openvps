/**
 * Ed25519 deploy keys in the formats OpenSSH and Git hosts expect, made with node:crypto
 * (OpenSSH cannot read the PEM that Node exports for Ed25519).
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const str = (v: Buffer | string): Buffer => {
  const data = Buffer.from(v);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, data]);
};

export function generateDeployKey(comment: string): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('ed25519');
  const jwk = pair.privateKey.export({ format: 'jwk' });
  const pub = Buffer.from(jwk.x!, 'base64url');
  const seed = Buffer.from(jwk.d!, 'base64url');
  const type = 'ssh-ed25519';
  const publicBlob = Buffer.concat([str(type), str(pub)]);

  const check = randomBytes(4);
  let secret = Buffer.concat([check, check, str(type), str(pub), str(Buffer.concat([seed, pub])), str(comment)]);
  // Padding 1, 2, 3... up to the cipher block size (8 for "none").
  const pad = (8 - (secret.length % 8)) % 8;
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  const count = Buffer.from([0, 0, 0, 1]);
  const file = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), count, str(publicBlob), str(secret)]);
  const body = file.toString('base64').replace(/.{70}/g, '$&\n').replace(/\n$/, '');
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `${type} ${publicBlob.toString('base64')} ${comment}`,
  };
}
