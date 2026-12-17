import { useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useAppState } from '../store/index.js';
import { makeVariants } from '../utils/animations';
import { useReducedMotion } from 'framer-motion';
import { ComplianceDashboard } from '../components/ComplianceDashboard';
import { Breadcrumb } from '../components/Breadcrumb';
import { uploadKycDocument } from '../api/compliance';
import { ALLOWED_DOCUMENT_TYPES, validateDocumentFile } from '../utils/validateDocumentFile';

const BREADCRUMB_TRAIL = [
  { label: 'Home', path: '/' },
  { label: 'Compliance', path: null },
];

function KycDocumentUpload() {
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const busyRef = useRef(false);

  // Shared by the file input and the drop zone: `accept` does not apply to drops.
  const handleFiles = async (files) => {
    if (busyRef.current || files.length === 0) return;

    setError(null);
    setSuccess(null);

    if (files.length > 1) {
      setError('Please upload one document at a time.');
      return;
    }

    const [file] = files;
    busyRef.current = true;
    setBusy(true);
    try {
      const validationError = await validateDocumentFile(file);
      if (validationError) {
        setError(validationError);
        return;
      }
      await uploadKycDocument(file);
      setSuccess(`"${file.name}" was uploaded.`);
    } catch (err) {
      setError(err?.normalized?.message || 'Failed to upload the document. Please try again.');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleChange = (e) => {
    const files = Array.from(e.target.files ?? []);
    // Clear the input so picking the same file again still fires onChange.
    e.target.value = '';
    handleFiles(files);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    handleFiles(Array.from(e.dataTransfer?.files ?? []));
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    setDragging(true);
  };

  return (
    <div className="fu-container">
      <div
        className={`fu-dropzone${dragging ? ' fu-dropzone--active' : ''}`}
        data-testid="kyc-document-dropzone"
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={() => setDragging(false)}
      >
        <label htmlFor="kyc-document" className="fu-dropzone-text">
          Upload identity document
        </label>
        <p id="kyc-document-hint" className="fu-dropzone-hint">
          Choose a file or drop it here. PDF, JPEG or PNG only.
        </p>
        <input
          id="kyc-document"
          type="file"
          accept={ALLOWED_DOCUMENT_TYPES.join(',')}
          aria-describedby="kyc-document-hint"
          disabled={busy}
          onChange={handleChange}
        />
      </div>
      {error && (
        <p role="alert" className="fu-error">
          {error}
        </p>
      )}
      <p role="status">{busy ? 'Uploading document…' : success}</p>
    </div>
  );
}

export function CompliancePage() {
  const { account } = useAppState();
  const prefersReduced = useReducedMotion();
  const v = makeVariants(prefersReduced);

  if (!account) {
    return (
      <motion.section className="section" variants={v.fadeSlide}>
        <Breadcrumb items={BREADCRUMB_TRAIL} />
        <p>No account loaded. Create or import an account to access compliance features.</p>
      </motion.section>
    );
  }

  return (
    <motion.section className="section" variants={v.fadeSlide}>
      <h2>Compliance</h2>
      <Breadcrumb items={BREADCRUMB_TRAIL} />
      <KycDocumentUpload />
      <ComplianceDashboard />
    </motion.section>
  );
}
