import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export interface CertInfo {
  exists: boolean;
  validTo: Date | null;
  daysLeft: number | null;
  subject: string | null;
}

/** 读取 HTTPS 证书，看还有几天过期。 */
export async function readCertInfo(file: string): Promise<CertInfo> {
  try {
    const pem = await readFile(file);
    const cert = new X509Certificate(pem);
    const validTo = new Date(cert.validTo);
    const daysLeft = (validTo.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    return { exists: true, validTo, daysLeft: Math.round(daysLeft * 10) / 10, subject: cert.subjectAltName ?? cert.subject };
  } catch {
    return { exists: false, validTo: null, daysLeft: null, subject: null };
  }
}
