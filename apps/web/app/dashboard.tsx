'use client';

import type { CloudFile } from '@cloud-hub/contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { authClient } from '../lib/auth-client';
import {
  filterAndSortFiles,
  formatFileSize,
  formatModifiedAt,
  type FileSort,
} from './dashboard-utils';

type Provider = 'google-drive' | 'dropbox';
type Filter = 'all' | Provider;
type Status = 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled';
type ConflictStrategy = 'fail' | 'rename';
type Connection = {
  id: string;
  provider: Provider;
  accountEmail: string | null;
  accountName: string | null;
  status: string;
};
type Crumb = { name: string; remoteId: string };
type Transfer = {
  id: string;
  sourceName: string;
  destinationConnectionId: string;
  destinationParentRemoteId: string | null;
  destinationName: string;
  conflictStrategy: ConflictStrategy;
  status: Status;
  progressBytes: string;
  sourceSizeBytes: string | null;
  errorCode: string | null;
};

const names: Record<Provider, string> = { 'google-drive': 'Google Drive', dropbox: 'Dropbox' };
const statuses = ['queued', 'running', 'retrying', 'succeeded', 'failed', 'cancelled'];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object';

function parseFile(value: unknown): CloudFile | null {
  if (
    !isRecord(value) ||
    typeof value.remoteId !== 'string' ||
    typeof value.connectionId !== 'string' ||
    typeof value.name !== 'string' ||
    (value.provider !== 'google-drive' && value.provider !== 'dropbox') ||
    (value.kind !== 'file' && value.kind !== 'folder')
  )
    return null;
  const date = (input: unknown) =>
    typeof input === 'string' && !Number.isNaN(new Date(input).getTime()) ? new Date(input) : null;
  return {
    remoteId: value.remoteId,
    connectionId: value.connectionId,
    provider: value.provider,
    name: value.name,
    kind: value.kind,
    mimeType: typeof value.mimeType === 'string' ? value.mimeType : null,
    sizeBytes: typeof value.sizeBytes === 'number' ? value.sizeBytes : null,
    createdAt: date(value.createdAt),
    modifiedAt: date(value.modifiedAt),
    parentRemoteId: typeof value.parentRemoteId === 'string' ? value.parentRemoteId : null,
    webUrl:
      typeof value.webUrl === 'string' && value.webUrl.startsWith('https://') ? value.webUrl : null,
    providerMetadata: {},
  };
}

function parseConnection(value: unknown): Connection | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    (value.provider !== 'google-drive' && value.provider !== 'dropbox')
  )
    return null;
  return {
    id: value.id,
    provider: value.provider,
    accountEmail: typeof value.accountEmail === 'string' ? value.accountEmail : null,
    accountName: typeof value.accountName === 'string' ? value.accountName : null,
    status: typeof value.status === 'string' ? value.status : 'unknown',
  };
}

function parseTransfer(value: unknown): Transfer | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.sourceName !== 'string' ||
    typeof value.destinationConnectionId !== 'string' ||
    typeof value.destinationName !== 'string' ||
    typeof value.progressBytes !== 'string' ||
    (typeof value.sourceSizeBytes !== 'string' && value.sourceSizeBytes !== null) ||
    (typeof value.destinationParentRemoteId !== 'string' &&
      value.destinationParentRemoteId !== null) ||
    (value.conflictStrategy !== 'fail' && value.conflictStrategy !== 'rename') ||
    !statuses.includes(String(value.status))
  )
    return null;
  return {
    id: value.id,
    sourceName: value.sourceName,
    destinationConnectionId: value.destinationConnectionId,
    destinationParentRemoteId: value.destinationParentRemoteId,
    destinationName: value.destinationName,
    conflictStrategy: value.conflictStrategy,
    status: value.status as Status,
    progressBytes: value.progressBytes,
    sourceSizeBytes: value.sourceSizeBytes,
    errorCode: typeof value.errorCode === 'string' ? value.errorCode : null,
  };
}

function errorFor(response: Response): string {
  if (response.status === 401) return 'Sua sessão expirou ou esta conexão precisa ser refeita.';
  if (response.status === 409)
    return 'Reconecte as contas ou escolha outra opção para concluir a transferência.';
  return 'Não foi possível concluir a solicitação. Tente novamente.';
}

export function Dashboard({ userEmail }: { readonly userEmail: string }) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [selectedId, setSelectedId] = useState<string>();
  const [crumbs, setCrumbs] = useState<Crumb[]>([]);
  const [files, setFiles] = useState<CloudFile[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<FileSort>('name');
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [source, setSource] = useState<CloudFile>();
  const [destinationId, setDestinationId] = useState<string>();
  const [destinationCrumbs, setDestinationCrumbs] = useState<Crumb[]>([]);
  const [destinationFolders, setDestinationFolders] = useState<CloudFile[]>([]);
  const [conflict, setConflict] = useState<ConflictStrategy>('fail');
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState<Provider>();

  const active = useMemo(
    () => connections.filter((item) => item.status === 'active'),
    [connections],
  );
  const selected = active.find((item) => item.id === selectedId);
  const parentId = crumbs.at(-1)?.remoteId ?? null;
  const destinationParentId = destinationCrumbs.at(-1)?.remoteId ?? null;
  const visible = useMemo(() => filterAndSortFiles(files, search, sort), [files, search, sort]);
  const inProgress = transfers.some((item) =>
    ['queued', 'running', 'retrying'].includes(item.status),
  );

  const loadConnections = useCallback(async () => {
    const response = await fetch('/api/cloud-connections', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(errorFor(response));
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) throw new Error('A resposta de conexões não foi reconhecida.');
    setConnections(
      payload.map(parseConnection).filter((item): item is Connection => Boolean(item)),
    );
  }, []);
  const loadTransfers = useCallback(async () => {
    const response = await fetch('/api/transfers', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(errorFor(response));
    const payload: unknown = await response.json();
    if (!Array.isArray(payload))
      throw new Error('A resposta de transferências não foi reconhecida.');
    setTransfers(payload.map(parseTransfer).filter((item): item is Transfer => Boolean(item)));
  }, []);
  const getFiles = useCallback(
    async (connectionId: string, parent: string | null, pageCursor?: string | null) => {
      const parameters = new URLSearchParams({ pageSize: '50' });
      if (parent) parameters.set('parentRemoteId', parent);
      if (pageCursor) parameters.set('cursor', pageCursor);
      const response = await fetch(
        `/api/cloud-connections/${encodeURIComponent(connectionId)}/files?${parameters}`,
        { credentials: 'same-origin' },
      );
      if (!response.ok) throw new Error(errorFor(response));
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload.items))
        throw new Error('A resposta de arquivos não foi reconhecida.');
      return {
        items: payload.items.map(parseFile).filter((item): item is CloudFile => Boolean(item)),
        next: typeof payload.nextCursor === 'string' ? payload.nextCursor : null,
      };
    },
    [],
  );
  const loadDestinationFolders = useCallback(async () => {
    if (!source || !destinationId) return;
    try {
      setDestinationFolders(
        (await getFiles(destinationId, destinationParentId)).items.filter(
          (item) => item.kind === 'folder',
        ),
      );
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Não foi possível carregar as pastas de destino.',
      );
    }
  }, [destinationId, destinationParentId, getFiles, source]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void Promise.all([loadConnections(), loadTransfers()]).catch((reason: unknown) =>
        setError(
          reason instanceof Error ? reason.message : 'Não foi possível carregar o dashboard.',
        ),
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadConnections, loadTransfers]);
  useEffect(() => {
    const load = async () => {
      try {
        if (filter === 'all' && !selectedId) {
          const results = await Promise.all(
            active.map((connection) => getFiles(connection.id, null)),
          );
          setFiles(results.flatMap((result) => result.items));
          setCursor(null);
        } else if (selected) {
          const result = await getFiles(selected.id, parentId);
          setFiles(result.items);
          setCursor(result.next);
        }
      } catch (reason) {
        setError(
          reason instanceof Error ? reason.message : 'Não foi possível carregar os arquivos.',
        );
      }
    };
    if (active.length) void load();
  }, [active, filter, getFiles, parentId, selected, selectedId]);
  useEffect(() => {
    if (!source) return;
    const timer = window.setTimeout(() => void loadDestinationFolders(), 0);
    return () => window.clearTimeout(timer);
  }, [loadDestinationFolders, source]);
  useEffect(() => {
    if (!inProgress) return;
    const timer = window.setInterval(() => void loadTransfers(), 3_000);
    return () => window.clearInterval(timer);
  }, [inProgress, loadTransfers]);

  function chooseConnection(connection: Connection) {
    setFilter(connection.provider);
    setSelectedId(connection.id);
    setCrumbs([]);
    setSearch('');
  }
  function chooseSource(file: CloudFile) {
    setSource(file);
    setDestinationId(active.find((item) => item.id !== file.connectionId)?.id ?? active[0]?.id);
    setDestinationCrumbs([]);
    setConflict('fail');
    setError(undefined);
  }
  async function createTransfer() {
    if (!source || !destinationId) return;
    setLoading(true);
    try {
      const response = await fetch('/api/transfers', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceConnectionId: source.connectionId,
          sourceRemoteId: source.remoteId,
          sourceName: source.name,
          sourceMimeType: source.mimeType,
          sourceSizeBytes: source.sizeBytes,
          destinationConnectionId: destinationId,
          destinationParentRemoteId: destinationParentId,
          destinationName: source.name,
          conflictStrategy: conflict,
        }),
      });
      if (!response.ok) throw new Error(errorFor(response));
      setSource(undefined);
      setNotice(
        'Transferência adicionada à fila. O arquivo é enviado diretamente entre os provedores.',
      );
      await loadTransfers();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'Não foi possível criar a transferência.',
      );
    } finally {
      setLoading(false);
    }
  }
  async function cancelTransfer(id: string) {
    const response = await fetch(`/api/transfers/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      setError(errorFor(response));
      return;
    }
    await loadTransfers();
  }
  async function connectProvider(provider: Provider) {
    setConnecting(provider);
    setError(undefined);
    try {
      const response = await fetch(`/api/cloud-connections/${provider}/connect`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      const payload: unknown = await response.json();
      if (
        !response.ok ||
        !isRecord(payload) ||
        typeof payload.authorizationUrl !== 'string' ||
        !payload.authorizationUrl.startsWith('https://')
      ) {
        throw new Error(`Não foi possível iniciar a conexão com ${names[provider]}.`);
      }
      window.location.assign(payload.authorizationUrl);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : `Não foi possível conectar ${names[provider]}.`,
      );
      setConnecting(undefined);
    }
  }

  return (
    <main className="mx-auto min-h-screen max-w-6xl p-6 sm:p-10">
      <header className="flex flex-col gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm font-semibold text-sky-700">Cloud Hub</p>
          <h1 className="mt-1 text-3xl font-bold">Seus arquivos em um só lugar</h1>
          <p className="mt-2 text-sm text-slate-600">Sessão ativa: {userEmail}</p>
        </div>
        <button
          className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium"
          onClick={() => void authClient.signOut()}
          type="button"
        >
          Sair
        </button>
      </header>
      {notice ? <p className="mt-4 rounded bg-sky-50 p-3 text-sm text-sky-900">{notice}</p> : null}
      {error ? <p className="mt-4 rounded bg-red-50 p-3 text-sm text-red-800">{error}</p> : null}
      <section className="mt-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold">Conexões</h2>
          <div className="flex gap-2">
            {(['google-drive', 'dropbox'] as const).map((provider) => (
              <button
                className="rounded bg-sky-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                disabled={Boolean(connecting)}
                key={provider}
                onClick={() => void connectProvider(provider)}
                type="button"
              >
                {connecting === provider ? 'Redirecionando…' : `Conectar ${names[provider]}`}
              </button>
            ))}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {(['all', 'google-drive', 'dropbox'] as const).map((item) => (
            <button
              className={`rounded-full px-3 py-1.5 text-sm ${filter === item ? 'bg-slate-900 text-white' : 'bg-slate-200'}`}
              key={item}
              onClick={() => {
                setFilter(item);
                setSelectedId(
                  item === 'all'
                    ? undefined
                    : active.find((connection) => connection.provider === item)?.id,
                );
                setCrumbs([]);
              }}
              type="button"
            >
              {item === 'all' ? 'Todas' : names[item]}
            </button>
          ))}
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {active
            .filter((connection) => filter === 'all' || connection.provider === filter)
            .map((connection) => (
              <button
                className="rounded-lg border border-slate-200 p-4 text-left"
                key={connection.id}
                onClick={() => chooseConnection(connection)}
                type="button"
              >
                <span className="block font-semibold text-sky-800">
                  {names[connection.provider]}
                </span>
                {connection.accountName ?? connection.accountEmail ?? 'Conta conectada'}
              </button>
            ))}
        </div>
      </section>
      <section className="mt-10">
        <div className="flex flex-col justify-between gap-3 border-b border-slate-200 pb-4 sm:flex-row">
          <div>
            <h2 className="text-xl font-semibold">Arquivos</h2>
            <p className="mt-1 text-sm text-slate-600">
              {filter === 'all' && !selectedId
                ? 'Raiz combinada das conexões ativas.'
                : 'Selecione um arquivo para transferir.'}
            </p>
          </div>
          <div className="flex gap-2">
            <input
              aria-label="Buscar nos itens carregados"
              className="rounded border px-3 py-2 text-sm"
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Buscar nesta página"
              value={search}
            />
            <select
              aria-label="Ordenar arquivos"
              className="rounded border px-3 py-2 text-sm"
              onChange={(event) => setSort(event.target.value as FileSort)}
              value={sort}
            >
              <option value="name">Nome</option>
              <option value="modified-desc">Modificação mais recente</option>
            </select>
          </div>
        </div>
        {selected ? (
          <nav className="mt-3 text-sm">
            <button className="text-sky-700" onClick={() => setCrumbs([])} type="button">
              Raiz
            </button>
            {crumbs.map((crumb, index) => (
              <span key={crumb.remoteId}>
                {' '}
                /{' '}
                <button
                  className="text-sky-700"
                  onClick={() => setCrumbs((current) => current.slice(0, index + 1))}
                  type="button"
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </nav>
        ) : null}
        <div className="mt-4 overflow-x-auto rounded border border-slate-200">
          <table className="w-full min-w-[700px] text-left text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-4 py-3">Nome</th>
                <th className="px-4 py-3">Tipo</th>
                <th className="px-4 py-3">Tamanho</th>
                <th className="px-4 py-3">Modificado</th>
                <th className="px-4 py-3">Origem</th>
                <th className="px-4 py-3">Ações</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((file) => (
                <tr className="border-t" key={`${file.connectionId}:${file.remoteId}`}>
                  <td className="px-4 py-3">
                    {file.kind === 'folder' ? (
                      <button
                        className="text-sky-700"
                        onClick={() => {
                          const connection = active.find((item) => item.id === file.connectionId);
                          if (connection) chooseConnection(connection);
                          setCrumbs([{ name: file.name, remoteId: file.remoteId }]);
                        }}
                        type="button"
                      >
                        📁 {file.name}
                      </button>
                    ) : (
                      file.name
                    )}
                  </td>
                  <td className="px-4 py-3">{file.kind === 'folder' ? 'Pasta' : 'Arquivo'}</td>
                  <td className="px-4 py-3">{formatFileSize(file.sizeBytes)}</td>
                  <td className="px-4 py-3">{formatModifiedAt(file.modifiedAt)}</td>
                  <td className="px-4 py-3">{names[file.provider as Provider]}</td>
                  <td className="px-4 py-3">
                    {file.kind === 'file' ? (
                      <button
                        className="rounded border border-sky-700 px-2 py-1 text-sky-800"
                        onClick={() => chooseSource(file)}
                        type="button"
                      >
                        Transferir
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {cursor && selected ? (
          <button
            className="mt-4 rounded border px-3 py-2 text-sm"
            onClick={() =>
              void getFiles(selected.id, parentId, cursor).then((result) => {
                setFiles((current) => [...current, ...result.items]);
                setCursor(result.next);
              })
            }
            type="button"
          >
            Carregar mais
          </button>
        ) : null}
      </section>
      <section className="mt-10 border-t pt-8">
        <h2 className="text-xl font-semibold">Transferências</h2>
        <p className="mt-1 text-sm text-slate-600">O conteúdo não é armazenado no Cloud Hub.</p>
        {source ? (
          <div className="mt-4 rounded border border-sky-200 bg-sky-50 p-4">
            <h3 className="font-semibold">Transferir {source.name}</h3>
            <label className="mt-3 block text-sm font-medium">
              Conta de destino
              <select
                className="mt-1 block w-full rounded border bg-white p-2"
                onChange={(event) => {
                  setDestinationId(event.target.value);
                  setDestinationCrumbs([]);
                }}
                value={destinationId ?? ''}
              >
                {active.map((connection) => (
                  <option key={connection.id} value={connection.id}>
                    {names[connection.provider]} —{' '}
                    {connection.accountName ?? connection.accountEmail ?? 'Conta'}
                  </option>
                ))}
              </select>
            </label>
            <div className="mt-3">
              <p className="text-sm font-medium">Pasta de destino</p>
              <p className="text-sm">
                <button
                  className="text-sky-700"
                  onClick={() => setDestinationCrumbs([])}
                  type="button"
                >
                  Raiz
                </button>
                {destinationCrumbs.map((crumb, index) => (
                  <span key={crumb.remoteId}>
                    {' '}
                    /{' '}
                    <button
                      className="text-sky-700"
                      onClick={() => setDestinationCrumbs((current) => current.slice(0, index + 1))}
                      type="button"
                    >
                      {crumb.name}
                    </button>
                  </span>
                ))}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {destinationFolders.map((folder) => (
                  <button
                    className="rounded border bg-white px-2 py-1 text-sm"
                    key={folder.remoteId}
                    onClick={() =>
                      setDestinationCrumbs((current) => [
                        ...current,
                        { name: folder.name, remoteId: folder.remoteId },
                      ])
                    }
                    type="button"
                  >
                    📁 {folder.name}
                  </button>
                ))}
              </div>
            </div>
            <label className="mt-3 block text-sm font-medium">
              Conflito de nome
              <select
                className="mt-1 block rounded border bg-white p-2"
                onChange={(event) => setConflict(event.target.value as ConflictStrategy)}
                value={conflict}
              >
                <option value="fail">Não transferir se já existir</option>
                <option value="rename">Criar cópia com novo nome</option>
              </select>
            </label>
            <div className="mt-4 flex gap-2">
              <button
                className="rounded bg-sky-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                disabled={loading || !destinationId}
                onClick={() => void createTransfer()}
                type="button"
              >
                {loading ? 'Adicionando…' : 'Adicionar à fila'}
              </button>
              <button
                className="rounded border px-3 py-2 text-sm"
                onClick={() => setSource(undefined)}
                type="button"
              >
                Cancelar
              </button>
            </div>
          </div>
        ) : null}
        <div className="mt-4 overflow-x-auto rounded border border-slate-200">
          <table className="w-full min-w-[650px] text-left text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="px-4 py-3">Arquivo</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Progresso</th>
                <th className="px-4 py-3">Conflito</th>
                <th className="px-4 py-3">Ações</th>
              </tr>
            </thead>
            <tbody>
              {transfers.map((transfer) => (
                <tr className="border-t" key={transfer.id}>
                  <td className="px-4 py-3">{transfer.sourceName}</td>
                  <td className="px-4 py-3">{transfer.status}</td>
                  <td className="px-4 py-3">
                    {formatFileSize(Number(transfer.progressBytes))}
                    {transfer.sourceSizeBytes
                      ? ` de ${formatFileSize(Number(transfer.sourceSizeBytes))}`
                      : ''}
                    {transfer.errorCode ? ` (${transfer.errorCode})` : ''}
                  </td>
                  <td className="px-4 py-3">
                    {transfer.conflictStrategy === 'rename' ? 'Renomear' : 'Não sobrescrever'}
                  </td>
                  <td className="px-4 py-3">
                    {['queued', 'running', 'retrying'].includes(transfer.status) ? (
                      <button
                        className="rounded border border-red-300 px-2 py-1 text-red-800"
                        onClick={() => void cancelTransfer(transfer.id)}
                        type="button"
                      >
                        Cancelar
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
