/**
 * #1710 — KYC documents are checked by MIME type and magic bytes before upload,
 * for both the file input and drag-and-drop.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CompliancePage } from './CompliancePage.jsx';
import { uploadKycDocument } from '../api/compliance';

vi.mock('../api/compliance', () => ({ uploadKycDocument: vi.fn() }));
vi.mock('../store/index.js', () => ({
  useAppState: () => ({ account: { publicKey: 'GTEST' } }),
}));
vi.mock('../components/ComplianceDashboard', () => ({ ComplianceDashboard: () => null }));
vi.mock('../components/Breadcrumb', () => ({ Breadcrumb: () => null }));

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
const EXE = [0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00];

const makeFile = (bytes, name, type) => new File([new Uint8Array(bytes)], name, { type });

const select = (...files) =>
  fireEvent.change(screen.getByLabelText('Upload identity document'), { target: { files } });
const drop = (...files) =>
  fireEvent.drop(screen.getByTestId('kyc-document-dropzone'), { dataTransfer: { files } });

const VALID = [
  ['PDF', PDF, 'id.pdf', 'application/pdf'],
  ['JPEG', JPEG, 'id.jpg', 'image/jpeg'],
  ['PNG', PNG, 'id.png', 'image/png'],
];

describe.each([
  ['file input', select],
  ['drag and drop', drop],
])('CompliancePage document upload via %s', (_label, provide) => {
  beforeEach(() => {
    vi.mocked(uploadKycDocument).mockReset().mockResolvedValue({});
    render(<CompliancePage />);
  });

  it.each(VALID)('uploads a valid %s', async (_type, bytes, name, type) => {
    const file = makeFile(bytes, name, type);
    provide(file);

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('was uploaded'));
    expect(uploadKycDocument).toHaveBeenCalledTimes(1);
    expect(uploadKycDocument).toHaveBeenCalledWith(file);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('rejects a disallowed MIME type', async () => {
    provide(makeFile(PDF, 'notes.txt', 'text/plain'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/not a supported file type/i);
    expect(uploadKycDocument).not.toHaveBeenCalled();
  });

  it.each([
    ['an executable renamed to .pdf', EXE, 'id.pdf', 'application/pdf'],
    ['a PNG declared as JPEG', PNG, 'id.jpg', 'image/jpeg'],
    ['a truncated PNG header', PNG.slice(0, 4), 'id.png', 'image/png'],
    ['an empty file', [], 'id.pdf', 'application/pdf'],
  ])('rejects %s', async (_case, bytes, name, type) => {
    provide(makeFile(bytes, name, type));

    expect(await screen.findByRole('alert')).toHaveTextContent(/do not match its file type/i);
    expect(uploadKycDocument).not.toHaveBeenCalled();
  });

  it('rejects multiple files at once', async () => {
    provide(makeFile(PDF, 'a.pdf', 'application/pdf'), makeFile(PNG, 'b.png', 'image/png'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/one document at a time/i);
    expect(uploadKycDocument).not.toHaveBeenCalled();
  });

  it('clears the previous error once a valid file is uploaded', async () => {
    provide(makeFile(EXE, 'id.pdf', 'application/pdf'));
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.getByLabelText('Upload identity document')).toBeEnabled());

    provide(makeFile(PDF, 'id.pdf', 'application/pdf'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('was uploaded'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows an error when the upload request fails', async () => {
    vi.mocked(uploadKycDocument).mockRejectedValue(new Error('network'));
    provide(makeFile(PDF, 'id.pdf', 'application/pdf'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/failed to upload/i);
  });
});
