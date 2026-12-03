import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket, Namespace } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';

export interface Notification {
  id: string;
  type: 'info' | 'success' | 'warning' | 'error';
  title: string;
  message: string;
  timestamp: Date;
  read: boolean;
  data?: any;
}

interface AuthenticatedSocket extends Socket {
  userId?: string;
  tenantId?: string;
}

@WebSocketGateway({
  cors: {
    origin: process.env.CORS_ORIGIN?.split(',') || ['http://localhost:3000'],
    credentials: true,
  },
  namespace: '/notifications',
})
export class NotificationGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(NotificationGateway.name);
  private connectedClients: Map<string, AuthenticatedSocket[]> = new Map();

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  afterInit(nsOrServer: Server) {
    // When using @WebSocketGateway({ namespace: ... }), afterInit receives the
    // Namespace object, not the Server. We need the parent Server for adapter setup.
    const ioServer: Server = (nsOrServer as unknown as Namespace).server ?? nsOrServer;

    const redisUrl = this.configService.get<string>('REDIS_URL');

    if (redisUrl) {
      this.setupRedisAdapter(ioServer, redisUrl);
    } else {
      this.logger.log('🔌 WebSocket Gateway initialized (no Redis, in-memory adapter)');
    }
  }

  private async setupRedisAdapter(ioServer: Server, redisUrl: string) {
    try {
      const pubClient = new Redis(redisUrl, {
        maxRetriesPerRequest: 3,
        // Nunca desistir: com `null` apos 3 tentativas o cliente ficava fechado para
        // sempre depois de um reinicio do Redis, e o proximo emit derrubava a API.
        retryStrategy(times) {
          return Math.min(times * 500, 5000);
        },
        lazyConnect: true,
      });

      await pubClient.connect();
      await pubClient.ping();

      const subClient = pubClient.duplicate();
      await subClient.connect();

      pubClient.on('error', (err) => {
        this.logger.error('Redis pub client error:', err.message);
      });

      subClient.on('error', (err) => {
        this.logger.error('Redis sub client error:', err.message);
      });

      ioServer.adapter(createAdapter(pubClient, subClient));
      this.logger.log('🔌 WebSocket Gateway initialized with Redis adapter');
    } catch (error) {
      this.logger.warn(`Redis unavailable (${(error as Error).message}), using in-memory adapter`);
      this.logger.log('🔌 WebSocket Gateway initialized (in-memory fallback)');
    }
  }

  async handleConnection(client: AuthenticatedSocket) {
    try {
      // Extrair token do handshake
      const token =
        client.handshake.auth.token ||
        client.handshake.headers.authorization?.replace('Bearer ', '');

      if (!token) {
        this.logger.warn('Conexão sem token - desconectando');
        client.disconnect();
        return;
      }

      // Verificar token
      const payload = this.jwtService.verify(token, {
        secret: this.configService.get<string>('JWT_SECRET'),
      });

      client.userId = payload.sub;
      client.tenantId = payload.tenantId;

      // Adicionar cliente ao mapa
      if (!this.connectedClients.has(payload.sub)) {
        this.connectedClients.set(payload.sub, []);
      }
      this.connectedClients.get(payload.sub)!.push(client);

      // Entrar na sala do tenant
      client.join(`tenant:${payload.tenantId}`);
      client.join(`user:${payload.sub}`);

      this.logger.log(
        `✅ Cliente conectado: ${payload.sub} tenant:${payload.tenantId} (${this.getConnectionCount()} total)`,
      );

      // Enviar confirmação
      client.emit('connected', {
        message: 'Conectado com sucesso',
        userId: payload.sub,
      });
    } catch (error) {
      this.logger.warn('Token inválido - desconectando cliente');
      client.disconnect();
    }
  }

  handleDisconnect(client: AuthenticatedSocket) {
    if (client.userId) {
      const userClients = this.connectedClients.get(client.userId);
      if (userClients) {
        const index = userClients.indexOf(client);
        if (index > -1) {
          userClients.splice(index, 1);
        }
        if (userClients.length === 0) {
          this.connectedClients.delete(client.userId);
        }
      }
      this.logger.log(
        `❌ Cliente desconectado: ${client.userId} (${this.getConnectionCount()} restantes)`,
      );
    }
  }

  @SubscribeMessage('subscribe')
  handleSubscribe(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { channel: string },
  ) {
    // Validar que usuario so pode se inscrever em canais do proprio tenant ou no seu.
    // Canais: `tenant:<tenantId>`, (escopo por entidade) `tenant:<tenantId>:entity:<slug>`
    // ou `user:<userId>`. Qualquer outro nome de sala e recusado.
    const channel = String(data.channel ?? '');
    const allowed = channel.startsWith('tenant:')
      ? channel.split(':')[1] === client.tenantId
      : channel === `user:${client.userId}`;
    if (!allowed) {
      this.logger.warn(`Usuario ${client.userId} tentou subscribe negado: ${channel}`);
      return { event: 'error', data: { message: 'Acesso negado' } };
    }

    client.join(data.channel);
    this.logger.log(`Cliente ${client.userId} inscrito em ${data.channel}`);
    return { event: 'subscribed', data: { channel: data.channel } };
  }

  @SubscribeMessage('unsubscribe')
  handleUnsubscribe(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { channel: string },
  ) {
    client.leave(data.channel);
    this.logger.log(`Cliente ${client.userId} saiu de ${data.channel}`);
    return { event: 'unsubscribed', data: { channel: data.channel } };
  }

  // Métodos para enviar notificações

  /**
   * Enviar notificação para um usuário específico
   */
  sendToUser(userId: string, notification: Notification) {
    this.safeEmit(() => this.server.to(`user:${userId}`).emit('notification', notification));
    this.logger.log(`📤 Notificação enviada para usuário: ${userId}`);
  }

  /**
   * O adaptador Redis lanca erro SINCRONO ("Connection is closed") quando o Redis
   * esta fora; sem isto a excecao escapava e derrubava o processo. Tempo real e
   * melhor esforco: perde o aviso, nao a API.
   */
  private safeEmit(fn: () => unknown) {
    try {
      fn();
    } catch (error) {
      this.logger.warn(`Envio em tempo real falhou: ${(error as Error).message}`);
    }
  }

  /**
   * Enviar notificação para todos os usuários de um tenant
   */
  sendToTenant(tenantId: string, notification: Notification) {
    this.safeEmit(() => this.server.to(`tenant:${tenantId}`).emit('notification', notification));
    this.logger.log(`📤 Notificação enviada para tenant: ${tenantId}`);
  }

  /**
   * Enviar evento para um canal específico
   */
  sendToChannel(channel: string, event: string, data: any) {
    this.safeEmit(() => this.server.to(channel).emit(event, data));
  }

  /**
   * Emit data-changed event with operation details for granular frontend updates.
   * Payload includes operation type, record data, and userId so the frontend
   * can surgically update/remove/add records without a full page refetch.
   *
   * @param excludeUserId - Optional userId to exclude from receiving this event (avoids infinite loops)
   */
  emitDataChanged(tenantId: string, payload: { operation: string; entitySlug: string; [key: string]: unknown }, excludeUserId?: string, excludeSocketId?: string) {
    // #19 item 8: escopo por (tenant, entidade). Emite para a sala do tenant
    // (todos que ouvem o tenant inteiro) E para a sala da entidade
    // (clientes que assinam so aquela entidade). socket.io deduplica a entrega
    // para sockets presentes nas duas salas. Backward-compat: a sala do tenant
    // continua recebendo tudo.
    const tenantRoom = `tenant:${tenantId}`;
    const entityRoom = `tenant:${tenantId}:entity:${payload.entitySlug}`;
    const target = this.server.to(tenantRoom).to(entityRoom);

    if (excludeSocketId) {
      // So a aba que fez a mudanca fica de fora (cada socket esta na sala com o proprio id)
      this.safeEmit(() => target.except(excludeSocketId).emit('data-changed', payload));
      this.logger.log(`📡 data-changed: ${payload.operation} ${payload.entitySlug} → ${tenantRoom}+${entityRoom} (exceto a aba de origem)`);
    } else if (excludeUserId) {
      // Broadcast EXCETO o usuário que originou a mudança (evita loop)
      this.safeEmit(() => target.except(`user:${excludeUserId}`).emit('data-changed', payload));
      this.logger.log(`📡 data-changed: ${payload.operation} ${payload.entitySlug} → ${tenantRoom}+${entityRoom} (exceto ${excludeUserId})`);
    } else {
      this.safeEmit(() => target.emit('data-changed', payload));
      this.logger.log(`📡 data-changed: ${payload.operation} ${payload.entitySlug} → ${tenantRoom}+${entityRoom}`);
    }
  }

  /**
   * Broadcast para todos os clientes conectados
   */
  broadcast(notification: Notification) {
    this.safeEmit(() => this.server.emit('notification', notification));
    this.logger.log(`📢 Broadcast enviado para todos`);
  }

  private getConnectionCount(): number {
    let count = 0;
    this.connectedClients.forEach((clients) => {
      count += clients.length;
    });
    return count;
  }

  /**
   * Verificar se um usuário está online
   */
  isUserOnline(userId: string): boolean {
    const clients = this.connectedClients.get(userId);
    return clients !== undefined && clients.length > 0;
  }

  /**
   * Obter lista de usuários online de um tenant
   */
  getOnlineUsers(tenantId: string): string[] {
    const onlineUsers: string[] = [];
    this.connectedClients.forEach((clients, userId) => {
      if (clients.some((c) => c.tenantId === tenantId)) {
        onlineUsers.push(userId);
      }
    });
    return onlineUsers;
  }
}
