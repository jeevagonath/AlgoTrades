import { Server } from 'socket.io';

class SocketService {
    private io: Server | null = null;

    init(io: Server) {
        this.io = io;
        //console.log('SocketService initialized with IO');
    }

    emit(event: string, data: any) {
        if (this.io) {
            // Debug: log price_update emits to help trace LTP updates in UI
            try {
                if (event === 'price_update' && data && (data.token || data.ltp !== undefined)) {
                    //console.log(`[SocketService] Emitting price_update token=${data.token} ltp=${data.ltp}`);
                }
            } catch (e) {
                console.log(`[SocketService] Error - Emitting price_update token=${data.token} ltp=${data.ltp} Error:`, e);
            }

            this.io.emit(event, data);
        }
    }

    getIO() {
        return this.io;
    }
}

export const socketService = new SocketService();
