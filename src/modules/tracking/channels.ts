/** Redis channels that carry live updates between servers. */
export const orderChannel = (orderId: string) => `order:${orderId}`;
export const riderChannel = (riderId: string) => `rider:${riderId}`;
