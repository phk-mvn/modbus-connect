// modbus/transport/web/serial.ts

import { Mutex } from 'async-mutex';
import { Logger, type ILogObj } from 'tslog';
import { createTsLogger } from '../../utils/logger.js';
import {
  EConnectionErrorType,
  ITransport,
  IWebSerialPort,
  IWebSerialPortOptions,
  IWebSerialTransportOptions,
  TDeviceStateHandler,
  TPortStateHandler,
  TRSMode,
} from '../../types/public.js';
import {
  ModbusBufferOverflowError,
  ModbusBufferUnderrunError,
  ModbusConfigError,
  ModbusDataConversionError,
  ModbusFlushError,
  ModbusTimeoutError,
  WebSerialConnectionError,
  WebSerialReadError,
  WebSerialTransportError,
  WebSerialWriteError,
  ModbusParityError,
  ModbusFramingError,
  ModbusOverrunError,
  ModbusCollisionError,
  ModbusNoiseError,
} from '../../core/errors.js';
import { TrafficSniffer } from '../trackers/traffic-sniffer.js';

const WEB_SERIAL_CONSTANTS = {
  MIN_BAUD_RATE: 300,
  MAX_BAUDRATE: 115200,
  MAX_READ_BUFFER_SIZE: 65536,
  POLL_INTERVAL_MS: 5,
} as const;

let webSerialTransportSequence = 0;

/**
 * WebSerialTransport provides an implementation of the Modbus transport layer
 * using the Web Serial API, suitable for browser-based serial communication.
 */
export default class WebSerialTransport implements ITransport {
  public isOpen: boolean = false;
  public logger: Logger<ILogObj>;

  private portFactory: () => Promise<IWebSerialPort>;
  private port: IWebSerialPort | null = null;
  private options: Required<IWebSerialTransportOptions>;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;

  private _sniffer: TrafficSniffer | null = null;
  private _snifferTransportId: string = `web-serial-${++webSerialTransportSequence}`;
  private _waitingForResponse: boolean = false;

  private _readBuffer: Uint8Array;
  private _readBufferHead: number = 0;
  private _readBufferTail: number = 0;
  private _readBufferCount: number = 0;

  private _connectedSlaveIds: Set<number> = new Set();

  private _isPortReady: boolean = false;
  private _reconnectAttempts: number = 0;
  private _shouldReconnect: boolean = true;
  private _isConnecting: boolean = false;
  private _isDisconnecting: boolean = false;

  private _isFlushing: boolean = false;
  private _pendingFlushPromises: Array<() => void> = [];
  private _reconnectTimer: NodeJS.Timeout | null = null;
  private _emptyReadCount: number = 0;
  private _readLoopActive: boolean = false;
  private _readLoopAbortController: AbortController | null = null;
  private _operationMutex: Mutex;

  private _connectionPromise: Promise<void> | null = null;
  private _resolveConnection: (() => void) | null = null;
  private _rejectConnection: ((reason?: Error | string | null) => void) | null = null;

  private _portClosePromise: Promise<void> | null = null;
  private _portCloseResolve: (() => void) | null = null;

  private _deviceStateHandler: TDeviceStateHandler | null = null;
  private _portStateHandler: TPortStateHandler | null = null;
  private _wasEverConnected: boolean = false;

  /**
   * Creates an instance of WebSerialTransport.
   *
   * @param portFactory - A function that returns a Promise for an IWebSerialPort instance.
   * @param options - Configuration options for the serial port and transport behavior.
   * @param options.baudRate - Communication baud rate (default: 9600).
   * @param options.dataBits - Number of data bits per character (default: 8).
   * @param options.stopBits - Number of stop bits (default: 1).
   * @param options.parity - Parity check mode ('none', 'even', 'odd', etc.) (default: 'none').
   * @param options.readTimeout - Read operation timeout in milliseconds (default: 1000).
   * @param options.writeTimeout - Write operation timeout in milliseconds (default: 1000).
   * @param options.reconnectInterval - Delay between reconnection attempts in milliseconds (default: 3000).
   * @param options.maxReconnectAttempts - Maximum reconnection attempts before giving up (default: Infinity).
   * @param options.maxEmptyReadsBeforeReconnect - Number of consecutive empty reads before triggering reconnect (default: 10).
   * @param options.RSMode - RS mode standard ('RS485' or 'RS232') (default: 'RS485').
   * @throws {WebSerialTransportError} If portFactory is not a function.
   */
  constructor(
    portFactory: () => Promise<IWebSerialPort>,
    options: IWebSerialTransportOptions = {}
  ) {
    if (typeof portFactory !== 'function') {
      throw new WebSerialTransportError(
        'A port factory function must be provided to WebSerialTransport'
      );
    }

    this.portFactory = portFactory;
    this.options = {
      baudRate: 9600,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      readTimeout: 1000,
      writeTimeout: 1000,
      reconnectInterval: 3000,
      maxReconnectAttempts: Infinity,
      maxEmptyReadsBeforeReconnect: 10,
      RSMode: options.RSMode || 'RS485',
      fallbacks: options.fallbacks ?? [],
      ...options,
    };

    this._readBuffer = new Uint8Array(WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE);
    this._operationMutex = new Mutex();

    this.logger = createTsLogger({
      name: 'WEB RTU',
    });

    this.logger.debug('Transport instance created');
  }

  /**
   * Attaches a TrafficSniffer instance to monitor and analyze raw Web Serial traffic.
   * This allows for sub-millisecond latency tracking and real-time protocol inspection.
   *
   * @param sniffer - The TrafficSniffer instance to use for monitoring.
   * @returns void
   */
  public setSniffer(sniffer: TrafficSniffer, transportId?: string): void {
    this._sniffer = sniffer;
    if (transportId) {
      this._snifferTransportId = transportId;
    }
  }

  /**
   * Gets the current RS Mode (e.g., RS485 or RS232).
   *
   * @returns The configured TRSMode value.
   */
  public getRSMode(): TRSMode {
    return this.options.RSMode;
  }

  /**
   * Sets the callback handler for tracking device connection states.
   *
   * @param handler - A function to be called when a device connection status changes.
   * @returns void
   */
  public setDeviceStateHandler(handler: TDeviceStateHandler): void {
    this._deviceStateHandler = handler;
  }

  /**
   * Sets the callback handler for serial port status changes.
   *
   * @param handler - A function to be called when the port is connected or disconnected.
   * @returns void
   */
  public setPortStateHandler(handler: TPortStateHandler): void {
    this._portStateHandler = handler;
  }

  /**
   * Disables tracking of connected Modbus slave devices.
   *
   * @returns Promise resolving when device tracking has been disabled.
   */
  public async disableDeviceTracking(): Promise<void> {
    this._deviceStateHandler = null;
    this.logger.warn('Device connection tracking disabled');
  }

  /**
   * Enables tracking of connected Modbus slave devices.
   *
   * @param handler - Optional new handler for device state updates.
   * @returns Promise resolving when device tracking has been enabled.
   */
  public async enableDeviceTracking(handler?: TDeviceStateHandler): Promise<void> {
    if (handler) {
      this._deviceStateHandler = handler;
    }
    this.logger.debug('Device connection tracking enabled');
  }

  /**
   * Notifies the transport that a specific slave device is connected.
   *
   * @param slaveId - The ID of the Modbus slave device.
   * @returns void
   */
  public notifyDeviceConnected(slaveId: number): void {
    if (this._connectedSlaveIds.has(slaveId)) {
      return;
    }
    this._connectedSlaveIds.add(slaveId);
    if (this._deviceStateHandler) {
      this._deviceStateHandler(slaveId, true);
    }
  }

  /**
   * Notifies the transport that a specific slave device has disconnected.
   *
   * @param slaveId - The ID of the Modbus slave device.
   * @param errorType - The category of the connection error.
   * @param errorMessage - A descriptive error message.
   * @returns void
   */
  public notifyDeviceDisconnected(
    slaveId: number,
    errorType: EConnectionErrorType,
    errorMessage: string
  ): void {
    if (!this._connectedSlaveIds.has(slaveId)) {
      return;
    }
    this._connectedSlaveIds.delete(slaveId);
    if (this._deviceStateHandler) {
      this._deviceStateHandler(slaveId, false, { type: errorType, message: errorMessage });
    }
  }

  /**
   * Manually removes a device from the internal connected devices set.
   *
   * @param slaveId - The ID of the Modbus slave device to remove.
   * @returns void
   */
  public removeConnectedDevice(slaveId: number): void {
    if (this._connectedSlaveIds.has(slaveId)) {
      this._connectedSlaveIds.delete(slaveId);
      this.logger.debug(`Manually removed device ${slaveId} from connected set`);
    }
  }

  /**
   * Internal check to determine if the port is open and ready for I/O operations.
   *
   * @returns True if the port is open, ready, and the writer is initialized.
   * @private
   */
  private isPortReady(): boolean {
    const ready = this.isOpen && this._isPortReady && this.writer !== null;
    return ready;
  }

  /**
   * Internal helper to trigger the port connection notification handler.
   *
   * @returns Promise resolving after notifying the port handler.
   * @private
   */
  private async _notifyPortConnected(): Promise<void> {
    this._wasEverConnected = true;
    if (this._portStateHandler) {
      this._portStateHandler(true, [], undefined);
    }
  }

  /**
   * Internal helper to trigger the port disconnection notification handler.
   *
   * @param errorType - The reason for disconnection (default: UnknownError).
   * @param errorMessage - Details regarding the disconnection.
   * @returns Promise resolving after notifying the port handler.
   * @private
   */
  private async _notifyPortDisconnected(
    errorType: EConnectionErrorType = EConnectionErrorType.UnknownError,
    errorMessage: string = 'Port disconnected'
  ): Promise<void> {
    if (!this._wasEverConnected) {
      this.logger.debug('Skipping DISCONNECTED - port was never connected');
      return;
    }

    if (this._portStateHandler) {
      this._portStateHandler(false, [], { type: errorType, message: errorMessage });
    }
  }

  /**
   * Handles the low-level physical closure of the serial port.
   *
   * @returns void
   * @private
   */
  private _handlerPortClose(): void {
    this.logger.info('WebSerial port physically closed (via close())');
    if (this._portCloseResolve) {
      this._portCloseResolve();
      this._portCloseResolve = null;
    }
    this._handleConnectionLoss('Port closed via close()');
  }

  /**
   * Monitors the closure promise to trigger cleanup when the port closes.
   *
   * @returns void
   * @private
   */
  private _watchForPortClose(): void {
    if (!this._portClosePromise) return;

    this._portClosePromise.then(() => this._handlerPortClose());
  }

  /**
   * Releases all resources associated with the transport, such as readers, writers, and buffers.
   *
   * @param hardClose - If true, attempts to close the underlying physical port as well (default: false).
   * @returns Promise resolving when all resources are cleaned up.
   * @private
   */
  private async _releaseAllResources(hardClose = false): Promise<void> {
    this.logger.debug('Releasing WebSerial resources');

    this._readLoopActive = false;
    if (this._readLoopAbortController) {
      this._readLoopAbortController.abort();
      this._readLoopAbortController = null;
    }

    if (this.reader) {
      await this.reader.cancel();
      this.reader.releaseLock();
      this.reader = null;
    }

    if (this.writer) {
      if (hardClose && this.port && this.port.writable) {
        try {
          await this.writer.close();
        } catch {
          // writer may already be in a failed state
        }
      }
      this.writer.releaseLock();
      this.writer = null;
    }

    if (hardClose && this.port) {
      await this.port.close();
      if (this._portCloseResolve) {
        this._portCloseResolve();
        this._portCloseResolve = null;
      }
      this.port = null;
    }

    this.isOpen = false;
    this._isPortReady = false;
    this._readBufferHead = 0;
    this._readBufferTail = 0;
    this._readBufferCount = 0;
    this._emptyReadCount = 0;
    this._isPortReady = false;
    this._emptyReadCount = 0;

    this._connectedSlaveIds.clear();
  }

  /**
   * Establishes a connection to the serial port.
   * Performs port configuration and initializes reading/writing streams.
   *
   * @returns Promise resolving when the connection is established or pending reconnect.
   * @throws {WebSerialConnectionError} If port factory returns invalid port or streams cannot be opened.
   * @throws {ModbusConfigError} If baud rate is out of valid range.
   */
  public async connect(): Promise<void> {
    if (this._isConnecting) {
      this.logger.warn('Connection had already started, waiting...');
      return this._connectionPromise ?? Promise.resolve();
    }

    if (!this.isOpen && !this._isConnecting && !this._isDisconnecting) {
      this.logger.debug('Transport in disconnected state, resetting resources');
      await this._releaseAllResources(false);
    }

    this._isConnecting = true;
    this._connectionPromise = new Promise((resolve, reject) => {
      this._resolveConnection = resolve;
      this._rejectConnection = reject;
    });
    // See node/serial.ts: the internal promise's rejection must not become unhandled.
    void this._connectionPromise.catch(() => undefined);

    try {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }

      this._shouldReconnect = true;
      this._reconnectAttempts = 0;
      this._emptyReadCount = 0;

      this.logger.debug('Requesting new SerialPort instance from factory...');

      if (this.port && this.isOpen) {
        this.logger.debug('Closing existing port before reconnecting');
        await this._releaseAllResources(true);
      }

      this.port = await this.portFactory();

      if (!this.port || typeof this.port.open !== 'function') {
        throw new WebSerialConnectionError('Port factory did not return a valid SerialPort object');
      }

      this.logger.debug('New SerialPort instance acquired');

      if (
        this.options.baudRate < WEB_SERIAL_CONSTANTS.MIN_BAUD_RATE ||
        this.options.baudRate > WEB_SERIAL_CONSTANTS.MAX_BAUDRATE
      ) {
        throw new ModbusConfigError(`Invalid baud rate: ${this.options.baudRate}`);
      }

      await this.port.open({
        baudRate: this.options.baudRate,
        dataBits: this.options.dataBits,
        stopBits: this.options.stopBits,
        parity: this.options.parity,
        flowControl: 'none',
      } as IWebSerialPortOptions);

      const readable = this.port.readable;
      const writable = this.port.writable;

      if (!readable || !writable) {
        this.logger.error('Serial port not readable/writable after open');
        await this._releaseAllResources(true);
        throw new WebSerialConnectionError('Serial port not readable/writable after open');
      }

      if (this.reader) {
        await this.reader.cancel();
        this.reader.releaseLock();
        this.reader = null;
      }

      if (this.writer) {
        this.writer.releaseLock();
        this.writer = null;
      }

      this.reader = readable.getReader();
      this.writer = writable.getWriter();
      this.isOpen = true;
      this._isPortReady = true;
      this._reconnectAttempts = 0;
      this._portClosePromise = new Promise<void>(resolve => (this._portCloseResolve = resolve));
      this._watchForPortClose();
      this._startReading();

      this.logger.info('WebSerial port opened successfully with new instance');

      await this._notifyPortConnected();

      if (this._resolveConnection) {
        this._resolveConnection();
        this._resolveConnection = null;
        this._rejectConnection = null;
      }
    } catch (err: unknown) {
      this.logger.error(`Failed to open WebSerial port: ${(err as Error).message}`);
      this.isOpen = false;
      this._isPortReady = false;
      this._isConnecting = false;

      if (this._wasEverConnected) {
        await this._notifyPortDisconnected(
          EConnectionErrorType.ConnectionLost,
          (err as Error).message
        );
      }

      if (
        this._shouldReconnect &&
        this._reconnectAttempts < this.options.maxReconnectAttempts &&
        !this._isPermanentOpenFailure(err as Error)
      ) {
        this.logger.info('Auto-reconnect enabled, starting reconnect process...');
        this._scheduleReconnect(err as Error);
        // Do not resolve connect(): the port is not yet open. Return a pending promise that
        // will resolve only when the reconnection actually opens the port (or reject upon
        // exhausting attempts)—otherwise, the controller would erroneously set the state to 'connected'.
        return this._connectionPromise ?? Promise.resolve();
      } else {
        if (this._rejectConnection) {
          this._rejectConnection(err as Error);
          this._resolveConnection = null;
          this._rejectConnection = null;
        }
        throw err;
      }
    } finally {
      this._isConnecting = false;
    }
  }

  /**
   * WebSerial throws browser DOMExceptions, such as "Failed to open serial port",
   * "Access to the port was denied", "The port does not exist", or "No port selected".
   *
   * @param error - The error to evaluate.
   * @returns True if the failure is unrecoverable without user action, false otherwise.
   * @private
   */
  private _isPermanentOpenFailure(error: Error): boolean {
    return /already in use|busy|permission|access denied|does not exist|file not found|no such device|invalid handle|cannot open|denied|not found/i.test(
      error.message
    );
  }

  /**
   * Starts the continuous reading loop from the serial port.
   * Appends incoming data to the internal read buffer.
   *
   * @returns void
   * @private
   */
  private _startReading(): void {
    if (this._readLoopActive) return;
    if (!this.isOpen || !this.reader) {
      this.logger.warn('Cannot start reading: port not open, no reader or loop already active');
      return;
    }

    this._readLoopActive = true;
    this._readLoopAbortController = new AbortController();

    const loop = async (): Promise<void> => {
      try {
        while (
          this.isOpen &&
          this.reader &&
          this._readLoopAbortController &&
          !this._readLoopAbortController.signal.aborted
        ) {
          try {
            const { value, done } = await this.reader.read();

            if (done || this._readLoopAbortController.signal.aborted) {
              break;
            }

            if (value && value.length > 0) {
              if (this._sniffer && this._waitingForResponse && this._readBufferCount === 0) {
                this._sniffer.recordRxStart(this._snifferTransportId);
                this._waitingForResponse = false;
              }

              this._emptyReadCount = 0;
              const chunkLen = value.length;

              if (this._readBufferCount + chunkLen > WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE) {
                this.logger.error('Buffer overflow detected');
                throw new ModbusBufferOverflowError(
                  this._readBufferCount + chunkLen,
                  WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE
                );
              }

              const spaceAtEnd = WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE - this._readBufferHead;

              if (chunkLen <= spaceAtEnd) {
                this._readBuffer.set(value, this._readBufferHead);
              } else {
                this._readBuffer.set(value.subarray(0, spaceAtEnd), this._readBufferHead);
                this._readBuffer.set(value.subarray(spaceAtEnd), 0);
              }

              this._readBufferHead =
                (this._readBufferHead + chunkLen) % WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE;
              this._readBufferCount += chunkLen;
            } else {
              this._emptyReadCount++;
              if (this._emptyReadCount >= this.options.maxEmptyReadsBeforeReconnect) {
                this.logger.warn(
                  `Max empty reads (${this.options.maxEmptyReadsBeforeReconnect}) reached. Triggering reconnect`
                );
                this._handleConnectionLoss('Too many empty reads');
                break;
              }
            }
          } catch (readErr: unknown) {
            if (this._readLoopAbortController.signal.aborted) {
              break;
            }
            this.logger.error(`Read error: ${(readErr as Error).message}`);
            this._handleConnectionLoss(`Read error: ${(readErr as Error).message}`);
            break;
          }
        }
      } catch (loopErr: unknown) {
        this._handleConnectionLoss(`Read loop failed: ${(loopErr as Error).message}`);
      } finally {
        this._readLoopActive = false;
      }
    };

    loop().catch(err => {
      this._handleConnectionLoss(`Read loop promise rejected: ${err.message}`);
    });
  }

  /**
   * Writes a buffer of data to the serial port.
   *
   * @param buffer - The Uint8Array to be sent.
   * @returns Promise resolving when the write operation completes.
   * @throws {ModbusFlushError} If a flush operation is in progress.
   * @throws {WebSerialWriteError} If the port is not ready for writing.
   * @throws {ModbusBufferUnderrunError} If the provided buffer is empty.
   * @throws {ModbusTimeoutError} If the write operation times out.
   */
  public async write(buffer: Uint8Array): Promise<void> {
    if (this._isFlushing) throw new ModbusFlushError();
    if (!this.isPortReady()) throw new WebSerialWriteError('Port is not ready for writing');
    if (buffer.length === 0) throw new ModbusBufferUnderrunError(0, 1);

    const release = await this._operationMutex.acquire();
    try {
      if (this._sniffer) {
        this._sniffer.recordTx(this._snifferTransportId, buffer, 'rtu');
        this._waitingForResponse = true;
      }

      const timeout = this.options.writeTimeout;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeout);

      try {
        await this.writer!.write(buffer);
      } catch (err: unknown) {
        if (abort.signal.aborted) {
          const timeoutError = new ModbusTimeoutError('Write timeout');
          this._onError(timeoutError);
          throw timeoutError;
        } else {
          const isPhysical =
            (err as Error).message.includes('failed to write') ||
            (err as Error).message.includes('device disconnected') ||
            (err as Error).message.includes('The device has been lost');

          if (isPhysical) {
            if (this.writer) {
              this.writer.releaseLock();
              this.writer = null;
            }

            if (this.port && this.isOpen) {
              this.port.close();
            }

            this._handleConnectionLoss('Write failed - port unplugged');
          } else {
            this._onError(err as Error);
          }
          throw err;
        }
      } finally {
        clearTimeout(timer);
        abort.abort();
      }
    } finally {
      release();
    }
  }

  /**
   * Reads a specified number of bytes from the internal buffer.
   * Waits for data to arrive if the buffer is currently insufficient.
   *
   * @param length - Number of bytes to read.
   * @param timeout - Maximum time to wait for data in milliseconds (defaults to configured readTimeout).
   * @returns A Promise that resolves to the requested Uint8Array.
   * @throws {WebSerialReadError} If the port is not ready or closed.
   * @throws {ModbusDataConversionError} If length <= 0.
   * @throws {ModbusFlushError} If the buffer is flushed while reading.
   * @throws {ModbusTimeoutError} If no data received within timeout.
   */
  public async read(
    length: number,
    timeout: number = this.options.readTimeout
  ): Promise<Uint8Array> {
    if (!this.isPortReady()) {
      throw new WebSerialReadError('Port is not ready');
    }

    if (length <= 0) {
      throw new ModbusDataConversionError(length, 'positive interger');
    }

    const release = await this._operationMutex.acquire();
    const start = Date.now();

    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        const check = () => {
          if (!this.isOpen) {
            return reject(new WebSerialReadError('Port is closed'));
          }

          if (this._isFlushing) {
            return reject(new ModbusFlushError());
          }

          if (this._readBufferCount >= length) {
            let result: Uint8Array;
            const spaceAtEnd = WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE - this._readBufferTail;

            if (length <= spaceAtEnd) {
              result = this._readBuffer.slice(this._readBufferTail, this._readBufferTail + length);
            } else {
              result = new Uint8Array(length);
              const part1 = this._readBuffer.subarray(this._readBufferTail);
              const part2 = this._readBuffer.subarray(0, length - spaceAtEnd);
              result.set(part1, 0);
              result.set(part2, part1.length);
            }

            this._readBufferTail =
              (this._readBufferTail + length) % WEB_SERIAL_CONSTANTS.MAX_READ_BUFFER_SIZE;
            this._readBufferCount -= length;

            if (this._sniffer) {
              this._sniffer.recordRxEnd(this._snifferTransportId, result, 'rtu');
            }

            return resolve(result);
          }

          if (Date.now() - start >= timeout) {
            return reject(
              new ModbusTimeoutError(`Read timeout: No data received within ${timeout}ms`)
            );
          }

          setTimeout(check, WEB_SERIAL_CONSTANTS.POLL_INTERVAL_MS);
        };
        check();
      });
    } finally {
      release();
    }
  }

  /**
   * Disconnects the transport and stops all ongoing operations and reconnection attempts.
   *
   * @returns Promise resolving when disconnect and cleanup are complete.
   */
  public async disconnect(): Promise<void> {
    this.logger.info('Disconnecting WebSerial transport...');
    this._shouldReconnect = false;
    this._isDisconnecting = true;

    try {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }

      await this._releaseAllResources(true);
      await this._notifyPortDisconnected(
        EConnectionErrorType.ManualDisconnect,
        'Port closed by user'
      );

      if (this._rejectConnection) {
        this._rejectConnection(new WebSerialConnectionError('Connection manually disconnected'));
        this._resolveConnection = null;
        this._rejectConnection = null;
      }

      this.logger.info('WebSerial transport disconnected successfully');
    } catch (err: unknown) {
      this.logger.error(`Error during WebSerial transport shutdown: ${(err as Error).message}`);
    } finally {
      this._isDisconnecting = false;
      this.isOpen = false;
      this._isPortReady = false;
      this.port = null;
      this.reader = null;
      this.writer = null;
    }
  }

  /**
   * Clears the current read buffer and resets the empty read counter.
   *
   * @returns Promise resolving when buffer is cleared.
   */
  public async flush(): Promise<void> {
    if (this._isFlushing) {
      await Promise.all(this._pendingFlushPromises);
      return;
    }

    this._isFlushing = true;
    new Promise<void>(resolve => {
      this._pendingFlushPromises.push(resolve);
    });

    try {
      this._readBufferHead = 0;
      this._readBufferTail = 0;
      this._readBufferCount = 0;
      this._emptyReadCount = 0;
    } finally {
      this._isFlushing = false;
      this._pendingFlushPromises.forEach(resolve => resolve());
      this._pendingFlushPromises = [];
    }
  }

  /**
   * Maps generic serial errors to specific Modbus error types and logs them.
   *
   * @param err - The Error object caught during communication.
   * @returns void
   * @private
   */
  private _onError(err: Error): void {
    this.logger.error(`Serial port ${this.port} error: ${err.message}`);
    if (err.message.includes('parity')) this._handleError(new ModbusParityError(err.message));
    else if (err.message.includes('frame')) this._handleError(new ModbusFramingError(err.message));
    else if (err.message.includes('overrun'))
      this._handleError(new ModbusOverrunError(err.message));
    else if (err.message.includes('collision'))
      this._handleError(new ModbusCollisionError(err.message));
    else if (err.message.includes('noise')) this._handleError(new ModbusNoiseError(err.message));
    else this._handleError(new WebSerialTransportError(err.message));
  }

  /**
   * Internal bridge to trigger connection loss handling upon a specific error.
   *
   * @param err - The error that occurred.
   * @returns void
   * @private
   */
  private _handleError(err: Error): void {
    this._handleConnectionLoss(`Error: ${err.message}`);
  }

  /**
   * Manages state changes when the connection is lost and decides whether to trigger reconnection.
   *
   * @param reason - A string describing why the connection was lost.
   * @returns void
   * @private
   */
  private _handleConnectionLoss(reason: string): void {
    if (!this.isOpen && !this._isConnecting) return;

    if (this._isConnecting && this._rejectConnection) {
      const err = new WebSerialConnectionError(`Connection lost during connect: ${reason}`);
      this._rejectConnection(err);
      this._resolveConnection = null;
      this._rejectConnection = null;
    }

    this.isOpen = false;
    this._isPortReady = false;
    this._readLoopActive = false;

    if (this.writer) {
      this.writer.releaseLock();
      this.writer = null;
    }

    this._notifyPortDisconnected(EConnectionErrorType.ConnectionLost, reason);

    if (this._shouldReconnect && !this._isDisconnecting) {
      this._scheduleReconnect(new Error(reason));
    }
  }

  /**
   * Schedules a reconnection attempt after a failure.
   *
   * @param err - The error that triggered the reconnection requirement.
   * @returns void
   * @private
   */
  private _scheduleReconnect(err: Error): void {
    if (!this._shouldReconnect || this._isDisconnecting) {
      return;
    }

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
    }

    if (this._reconnectAttempts >= this.options.maxReconnectAttempts) {
      const maxAttemptsError = new WebSerialConnectionError(
        `Max reconnect attempts (${this.options.maxReconnectAttempts}) reached`
      );

      this._notifyPortDisconnected(EConnectionErrorType.MaxReconnect, maxAttemptsError.message);

      if (this._rejectConnection) {
        this._rejectConnection(maxAttemptsError);
        this._resolveConnection = null;
        this._rejectConnection = null;
      }
      this._shouldReconnect = false;

      return;
    }

    this._reconnectAttempts++;
    this.logger.info(
      `Scheduling reconnect in ${this.options.reconnectInterval} ms (attempt ${this._reconnectAttempts}) due to: ${err.message}`
    );
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._attemptReconnect();
    }, this.options.reconnectInterval);
  }

  /**
   * Internal logic to perform a reconnection attempt by re-opening the port.
   *
   * @returns Promise resolving when reconnection succeeds or next retry is scheduled.
   * @private
   */
  private async _attemptReconnect(): Promise<void> {
    try {
      if (this.port && this.isOpen) {
        await this._releaseAllResources(true);
      }

      this.port = await this.portFactory();
      if (!this.port || typeof this.port.open !== 'function') {
        throw new Error('Port factory did not return a valid SerialPort object');
      }

      await this.port.open({
        baudRate: this.options.baudRate,
        dataBits: this.options.dataBits,
        stopBits: this.options.stopBits,
        parity: this.options.parity,
        flowControl: 'none',
      } as IWebSerialPortOptions);

      const readable = this.port.readable;
      const writable = this.port.writable;

      if (!readable || !writable) {
        throw new WebSerialConnectionError('Serial port not readable/writable after open');
      }

      if (this.reader) {
        await this.reader.cancel();
        this.reader.releaseLock();
        this.reader = null;
      }

      if (this.writer) {
        this.writer.releaseLock();
        this.writer = null;
      }

      this.reader = readable.getReader();
      this.writer = writable.getWriter();

      this.isOpen = true;
      this._isPortReady = true;
      this.isOpen = true;
      this._isPortReady = true;
      this._reconnectAttempts = 0;
      this._portClosePromise = new Promise<void>(resolve => {
        this._portCloseResolve = resolve;
      });
      this._watchForPortClose();
      this._startReading();

      this.logger.info('Reconnect successfully');
      await this._notifyPortConnected();

      if (this._resolveConnection) {
        this._resolveConnection();
        this._resolveConnection = null;
        this._rejectConnection = null;
      }
    } catch (err: unknown) {
      this._reconnectAttempts++;

      if (
        this._shouldReconnect &&
        !this._isDisconnecting &&
        this._reconnectAttempts <= this.options.maxReconnectAttempts
      ) {
        this._scheduleReconnect(err as Error);
      } else {
        const maxAttemptsError = new WebSerialConnectionError(
          `Max reconnect attempts (${this.options.maxReconnectAttempts}) reached`
        );
        await this._notifyPortDisconnected(
          EConnectionErrorType.MaxReconnect,
          maxAttemptsError.message
        );

        if (this._rejectConnection) {
          this._rejectConnection(maxAttemptsError);
          this._resolveConnection = null;
          this._rejectConnection = null;
        }
        this._shouldReconnect = false;
      }
    }
  }

  /**
   * Destroys the transport instance, cleaning up all resources and preventing future connections.
   *
   * @returns void
   */
  destroy(): void {
    this._shouldReconnect = false;

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    if (this._rejectConnection) {
      this._rejectConnection(new WebSerialTransportError('Transport destroyed'));
      this._resolveConnection = null;
      this._rejectConnection = null;
    }

    if (this._portCloseResolve) {
      this._portCloseResolve();
      this._portCloseResolve = null;
    }

    this._readLoopActive = false;
    this._releaseAllResources(true);
    this._notifyPortDisconnected(EConnectionErrorType.Destroyed, 'Transport destroyed');

    this.isOpen = false;
    this._isPortReady = false;
    this._isConnecting = false;
    this._isDisconnecting = false;
  }
}
