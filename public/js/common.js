import { bus } from './lib.js';

export const lockApp = () => bus.emit('lock-now');
export const openActivity = (nav) => nav.setTab('activity');
