import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { messageServices } from './message.service';
import { IGetChatsQuery, IGetMessagesQuery } from './message.interface';
import { ADMIN_SUPPORT_ROOM, emitToRooms } from '../../utils/socket';
import { toPublicUploadPath } from '@app/utils/filePathSanitizer';
import { removeUploadedFiles } from './message.cleanup';
import { hasBlocked } from './message.blocks';
import {
  getMyThreads as getMyThreadsService,
  IThreadQuery,
} from './message.threads';

const sendMessage = catchAsync(async (req: Request, res: Response) => {
  const imagePaths = Array.isArray(req.files)
    ? req.files.map((file: any) => toPublicUploadPath(file.path))
    : [];

  let result;
  try {
    result = await messageServices.sendMessage(req.user.userId, {
      bookingId: req.params.bookingId as string,
      text: req.body.text,
      imagePaths,
    });
  } catch (error) {
    // MA-1z2: refused send (403/409/400): do not keep the uploaded images.
    removeUploadedFiles(req.files);
    throw error;
  }

  // STORE-1: nothing is delivered to a receiver who blocked the sender (the
  // chat room is skipped too: the receiver may have joined it). Stored as usual.
  if (!(await hasBlocked(result.receiverId, result.senderId))) {
    // K25: one delivery per socket (chat room and the receiver's user room).
    emitToRooms(
      [`chat:${result.chatId}`, `user:${result.receiverId}`],
      'message:new',
      result as Record<string, unknown>,
    );
  }

  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Message sent successfully',
    data: result,
  });
});

// MA-1z: unread count and mark-seen for one booking's chat.
const getBookingUnreadCount = catchAsync(async (req: Request, res: Response) => {
  const result = await messageServices.getBookingUnreadCount(
    req.user.userId,
    req.params.bookingId as string,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Unread count retrieved successfully',
    data: result,
  });
});

const markBookingMessagesSeen = catchAsync(
  async (req: Request, res: Response) => {
    const result = await messageServices.markBookingMessagesSeen(
      req.user.userId,
      req.params.bookingId as string,
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Messages marked as seen',
      data: result,
    });
  },
);

const getBookingMessages = catchAsync(async (req: Request, res: Response) => {
  const result = await messageServices.getBookingMessages(
    req.user.userId,
    req.params.bookingId as string,
    req.query as unknown as IGetMessagesQuery,
  );

  if (!result.messages || !result.messages.length) {
    console.log('No messages found for this booking.');
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'No messages found for this booking.',
      data: result.messages,
    });
    return;
  }
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Messages retrieved successfully',
    data: result.messages,
    meta: result.meta,
  });
});

const getMyChats = catchAsync(async (req: Request, res: Response) => {
  const result = await messageServices.getMyChats(
    req.user.userId,
    req.query as unknown as IGetChatsQuery,
  );

  if (!result.chats || !result.chats.length) {
    console.log('No chats found.');
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'No chats found for this user.',
      data: result.chats,
    });
    return;
  }
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Chats retrieved successfully',
    data: result.chats,
    meta: result.meta,
  });
});

// MA-6f0: Messages screen thread list (booking threads + open support cases).
const getMyThreads = catchAsync(async (req: Request, res: Response) => {
  const result = await getMyThreadsService(
    req.user.userId,
    req.query as unknown as IThreadQuery,
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Threads retrieved successfully',
    data: { threads: result.data, support: result.support },
    meta: result.meta,
  });
});

const sendSupportMessageByUser = catchAsync(
  async (req: Request, res: Response) => {
    const imagePaths = Array.isArray(req.files)
      ? req.files.map((file: any) => toPublicUploadPath(file.path))
      : [];

    const result = await messageServices.sendSupportMessageByUser(
      req.user.userId,
      {
        text: req.body.text,
        imagePaths,
      },
    );

    // K25: once per socket; every connected staff member sees new support
    // messages, not only the admin who is the participant.
    emitToRooms(
      [
        `chat:${result.chatId}`,
        `user:${result.message.receiverId}`,
        ADMIN_SUPPORT_ROOM,
      ],
      'message:new',
      result.message as unknown as Record<string, unknown>,
    );

    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Support message sent successfully',
      data: result,
    });
  },
);

const getMySupportChats = catchAsync(async (req: Request, res: Response) => {
  const result = await messageServices.getMySupportChats(
    req.user.userId,
    req.query as unknown as IGetChatsQuery,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Support chats retrieved successfully',
    data: result.chats,
    meta: result.meta,
  });
});

const getMySupportMessages = catchAsync(async (req: Request, res: Response) => {
  const result = await messageServices.getSupportMessagesByChat(
    req.user.userId,
    {
      chatId: req.params.chatId as string,
      page: req.query.page as unknown as number,
      limit: req.query.limit as unknown as number,
    },
    req.user.role, // Pass the user role to the service
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Support messages retrieved successfully',
    data: result.messages,
    meta: result.meta,
  });
});

const getAdminSupportChats = catchAsync(async (req: Request, res: Response) => {
  const result = await messageServices.getAdminSupportChats(
    req.query as unknown as IGetChatsQuery,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Support chats retrieved successfully',
    data: result.chats,
    meta: {
      ...result.meta,
      stats: result.stats,
    },
  });
});

const getAdminSupportMessages = catchAsync(
  async (req: Request, res: Response) => {
    const result = await messageServices.getSupportMessagesByChat(
      req.user.userId,
      {
        chatId: req.params.chatId as string,
        page: req.query.page as unknown as number,
        limit: req.query.limit as unknown as number,
      },
      'admin',
    );

    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Support messages retrieved successfully',
      data: result.messages,
      meta: result.meta,
    });
  },
);

const replySupportMessageByAdmin = catchAsync(
  async (req: Request, res: Response) => {
    const imagePaths = Array.isArray(req.files)
      ? req.files.map((file: any) => file.path)
      : [];

    const result = await messageServices.replySupportMessageByAdmin(
      req.user.userId,
      req.params.chatId as string,
      {
        text: req.body.text,
        imagePaths,
      },
    );

    // K25: once per socket; other agents see the reply too.
    emitToRooms(
      [
        `chat:${result.chatId}`,
        `user:${result.message.receiverId}`,
        ADMIN_SUPPORT_ROOM,
      ],
      'message:new',
      result.message as unknown as Record<string, unknown>,
    );

    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Support reply sent successfully',
      data: result,
    });
  },
);

export const messageControllers = {
  sendMessage,
  getBookingUnreadCount,
  markBookingMessagesSeen,
  getBookingMessages,
  getMyChats,
  getMyThreads,
  sendSupportMessageByUser,
  getMySupportChats,
  getMySupportMessages,
  getAdminSupportChats,
  getAdminSupportMessages,
  replySupportMessageByAdmin,
};
