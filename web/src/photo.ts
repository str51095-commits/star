/** 照片先在手机上压缩再上传（长边最多 2000 像素）；PDF 和压缩不了的原样上传 */
export async function shrinkPhoto(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/')) return file;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    const g = canvas.getContext('2d')!;
    // 透明的地方铺白底，不然会变黑
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const out = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    const supported = ['image/jpeg', 'image/png', 'image/webp'].includes(file.type);
    return out && (out.size < file.size || !supported) ? out : file;
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}
