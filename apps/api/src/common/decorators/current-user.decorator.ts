import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export const CurrentUser = createParamDecorator(
  (data: string | undefined, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      return null;
    }

    // Aba do site que fez o pedido: o aviso de "dado mudou" volta para as outras abas e o app
    const socketId = request.headers?.['x-socket-id'];
    if (typeof socketId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(socketId)) {
      user.originSocketId = socketId;
    }

    return data ? user[data] : user;
  },
);
