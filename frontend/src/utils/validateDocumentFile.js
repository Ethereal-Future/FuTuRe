/**
 * Client-side validation for identity documents: the declared MIME type must be
 * allowed and the leading bytes must match that type. This gives fast feedback
 * only; the server must still validate uploads itself.
 */
const DOCUMENT_SIGNATURES = {
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
};

export const ALLOWED_DOCUMENT_TYPES = Object.keys(DOCUMENT_SIGNATURES);

function readLeadingBytes(file, length) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file.slice(0, length));
  });
}

/**
 * @param {File} file
 * @returns {Promise<string|null>} A user-facing error message, or null when valid.
 */
export async function validateDocumentFile(file) {
  if (!ALLOWED_DOCUMENT_TYPES.includes(file.type)) {
    return `"${file.name}" is not a supported file type. Please upload a PDF, JPEG or PNG.`;
  }

  const signature = DOCUMENT_SIGNATURES[file.type];
  let bytes;
  try {
    bytes = await readLeadingBytes(file, signature.length);
  } catch {
    return `"${file.name}" could not be read. Please try again.`;
  }

  if (!signature.every((byte, i) => bytes[i] === byte)) {
    return `The contents of "${file.name}" do not match its file type. Please upload a valid PDF, JPEG or PNG.`;
  }
  return null;
}
