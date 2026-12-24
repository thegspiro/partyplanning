import QRCode from 'qrcode';

const ERROR_CORRECTION = 'M';

export function qrSvg(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'svg', errorCorrectionLevel: ERROR_CORRECTION });
}

/** Large enough to print about 8 cm wide at 300 dots per inch. */
export function qrPng(url: string): Promise<Buffer> {
  return QRCode.toBuffer(url, { type: 'png', errorCorrectionLevel: ERROR_CORRECTION, width: 1000 });
}
