import { Request } from 'express';

/**
 * Interface para custom role no usuario autenticado
 */
export interface CurrentUserCustomRole {
  id: string;
  name: string;
  isSystem: boolean;
  rank: number; // 1 = topo; regra: so age sobre rank estritamente maior
  permissions: unknown[];
  modulePermissions: Record<string, unknown>;
  tenantPermissions: Record<string, unknown>;
}

/**
 * Interface para o usuario autenticado
 *
 * Usar em todos os services ao inves de `any`:
 * async create(dto: CreateUserDto, currentUser: CurrentUser) { ... }
 *
 * Extraido do token JWT pelo JwtStrategy
 */
export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  tenantId: string;
  customRoleId: string;
  customRole: CurrentUserCustomRole;
  // Portal do cliente: registro do cliente que a pessoa representa (sem = equipe da empresa).
  clientRecordId?: string;
  // Presente quando a sessao e uma impersonacao (ator real que assumiu este usuario).
  impersonatedBy?: { id: string; name: string };
  // Presente quando a requisicao veio de uma chave de API (age em nome de quem a criou).
  apiKey?: { id: string; name: string };
  // Sessao (aparelho) do token; ausente em tokens antigos e em chaves de API.
  sessionId?: string;
  // Aba do site que fez o pedido (header X-Socket-Id): o aviso em tempo real nao volta so para ela.
  originSocketId?: string;
}

/**
 * Payload do JWT Access Token
 */
export interface JwtPayload {
  sub: string; // userId
  email: string;
  tenantId: string;
  customRoleId: string;
  roleId?: string; // Same as customRoleId (legacy claim)
  permsV?: number; // versao das permissoes do cargo (refresh silencioso quando defasa)
  impersonatedBy?: { id: string; name: string }; // sessao de impersonacao
  sid?: string; // sessao (aparelho); encerrar a sessao invalida o token na hora
  iat?: number;
  exp?: number;
}

/**
 * Payload do JWT Refresh Token
 */
export interface RefreshTokenPayload {
  sub: string; // userId
  type: 'refresh';
  iat?: number;
  exp?: number;
}

/**
 * Request com usuario autenticado (Express)
 */
export interface AuthenticatedRequest extends Request {
  user: CurrentUser;
}
