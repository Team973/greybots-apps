import { parentPort, workerData } from 'node:worker_threads';
import { analyze } from './analyze';

parentPort!.postMessage(analyze(workerData));
