import type { Transfer } from '../generated/prisma/client.js';
import { Inject, Injectable } from '@nestjs/common';
import { Transform } from 'node:stream';

import { DropboxAdapter } from '../providers/dropbox.adapter.js';
import { ProviderTransferError } from '../providers/file-transfer.js';
import { GoogleDriveAdapter } from '../providers/google-drive.adapter.js';

type ProgressCallback = (progressBytes: bigint) => void;
type CancellationCheck = () => Promise<boolean>;
type TransferWithConnections = Transfer & {
  readonly sourceConnection: { readonly provider: string };
  readonly destinationConnection: { readonly provider: string };
};

@Injectable()
export class TransferContentService {
  constructor(
    @Inject(GoogleDriveAdapter) private readonly googleDrive: GoogleDriveAdapter,
    @Inject(DropboxAdapter) private readonly dropbox: DropboxAdapter,
  ) {}

  async transfer(
    transfer: TransferWithConnections,
    onProgress: ProgressCallback,
    isCancelled: CancellationCheck,
  ): Promise<void> {
    const source = this.getAdapter(transfer.sourceConnection.provider);
    const destination = this.getAdapter(transfer.destinationConnection.provider);
    const downloaded = await source.downloadFile({
      connectionId: transfer.sourceConnectionId,
      userId: transfer.userId,
      remoteId: transfer.sourceRemoteId,
    });
    let transferred = 0n;
    let lastCancellationCheck = 0n;
    const progress = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        transferred += BigInt(chunk.length);
        const checkCancellation = transferred - lastCancellationCheck >= 1_048_576n;
        if (!checkCancellation) {
          onProgress(transferred);
          callback(null, chunk);
          return;
        }

        lastCancellationCheck = transferred;
        void isCancelled().then(
          (cancelled) => {
            if (cancelled) {
              callback(new ProviderTransferError('transfer-cancelled', false));
              return;
            }

            onProgress(transferred);
            callback(null, chunk);
          },
          (error: unknown) => callback(error as Error),
        );
      },
    });

    downloaded.stream.on('error', (error) => progress.destroy(error));

    await destination.uploadFile({
      connectionId: transfer.destinationConnectionId,
      userId: transfer.userId,
      parentRemoteId: transfer.destinationParentRemoteId,
      fileName: transfer.destinationName,
      conflictStrategy: transfer.conflictStrategy === 'rename' ? 'rename' : 'fail',
      mimeType: transfer.sourceMimeType ?? downloaded.mimeType,
      sizeBytes: transfer.sourceSizeBytes ?? downloaded.sizeBytes,
      stream: downloaded.stream.pipe(progress),
    });
  }

  private getAdapter(provider: string): GoogleDriveAdapter | DropboxAdapter {
    if (provider === 'google-drive') {
      return this.googleDrive;
    }

    if (provider === 'dropbox') {
      return this.dropbox;
    }

    throw new ProviderTransferError('transfer-not-supported', false);
  }
}
