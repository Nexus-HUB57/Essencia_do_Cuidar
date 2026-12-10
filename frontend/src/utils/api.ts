import axios, { AxiosError } from 'axios';
import i18n from '../i18n/config';

// Em produção, a URL da API pode ser sobrescrita por window.__API_URL__
// (definida em runtime) ou por VITE_API_URL (build-time).
const API_BASE: string =
  (typeof window !== 'undefined' && (window as any).__API_URL__) ||
  (import.meta as any).env?.VITE_API_URL ||
  '/api';

const api = axios.create({
  baseURL: API_BASE,
  // A edge function do Netlify insiste até 5x quando o backend hibernado
  // devolve 502 (esperas de 0/1,5/3/6/10s). Com 15s o timeout do axios
  // cortava antes do retry, e o usuário via "timeout" em vez da resposta.
  timeout: 30000
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('essencia_token');
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (r) => r,
  (err: AxiosError<any>) => {
    if (err.response?.status === 401) {
      // Token inválido/expirado: limpa sessão
      localStorage.removeItem('essencia_token');
      localStorage.removeItem('essencia_user');
      if (location.pathname !== '/login' && location.pathname !== '/cadastro') {
        location.href = '/login';
      }
    }
    return Promise.reject(err);
  }
);

/**
 * Mensagem de erro por status HTTP, traduzida.
 *
 * POR QUE EXISTE
 *
 * Sem isto o usuário lia "Request failed with status code 502" — o texto
 * cru do axios, em inglês, sem explicar nada. O caso mais comum era o
 * cadastro: o backend hibernado (plano free do Render) devolvia 502 e o
 * formulário mostrava aquela frase sem sentido.
 *
 * A mensagem do backend continua tendo prioridade: quando o app sabe
 * dizer o que houve (ex.: "E-mail já cadastrado"), ela vale mais.
 */
function mensagemPorStatus(status?: number): string | undefined {
  switch (status) {
    case 401: return i18n.t('errors.unauthorized');
    case 403: return i18n.t('errors.forbidden');
    case 404: return i18n.t('errors.notFound');
    case 429: return i18n.t('errors.tooManyRequests');
    case 500: return i18n.t('errors.serverError');
    case 502:
    case 503:
    case 504: return i18n.t('errors.serverUnavailable');
    default: return undefined;
  }
}

export function getErrorMessage(err: unknown): string {
  const ax = err as AxiosError<any>;
  const data = ax?.response?.data;

  // `details` vem PRIMEIRO. A resposta de validação é
  // { error: 'Validação falhou', details: [{field, msg}] } — checando
  // `error` antes, o motivo (qual campo falhou, e por quê) nunca chegava
  // ao usuário: ele só via "Validação falhou", sem indicação de nada.
  const detalhes = data?.details;
  if (Array.isArray(detalhes) && detalhes.length > 0) {
    const lista = (detalhes as Array<{ field: string; msg: string }>)
      .map((x) => `${x.field}: ${x.msg}`)
      .join('; ');
    return data?.error ? `${data.error} — ${lista}` : lista;
  }
  if (data?.error) return data.error;

  // Sem mensagem do backend: traduz o status.
  const status = ax?.response?.status;
  const porStatus = mensagemPorStatus(status);
  if (porStatus) return porStatus;

  // Sem status (a requisição nem chegou ao servidor).
  if (ax?.code === 'ECONNABORTED' || ax?.code === 'ETIMEDOUT') {
    return i18n.t('errors.timeout');
  }
  if (!ax?.response) return i18n.t('errors.network');

  if (ax?.message) return ax.message;
  return i18n.t('errors.unexpected');
}

export default api;
