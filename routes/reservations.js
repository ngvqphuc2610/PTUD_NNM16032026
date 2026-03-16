var express = require('express');
var router = express.Router();
let mongoose = require('mongoose');
let { checkLogin } = require('../utils/authHandler.js');
let cartModel = require('../schemas/cart');
let inventoryModel = require('../schemas/inventories');
let productModel = require('../schemas/products');
let reservationModel = require('../schemas/reservations');

const RESERVATION_EXPIRE_MINUTES = 15;

function normalizeItems(items) {
    if (!Array.isArray(items)) {
        return [];
    }

    let mergedItems = new Map();
    for (const item of items) {
        if (!item || !item.product || !Number.isFinite(Number(item.quantity))) {
            continue;
        }

        let productId = String(item.product);
        let quantity = Number(item.quantity);
        if (quantity <= 0) {
            continue;
        }

        if (mergedItems.has(productId)) {
            mergedItems.get(productId).quantity += quantity;
        } else {
            mergedItems.set(productId, {
                product: productId,
                quantity: quantity
            });
        }
    }

    return Array.from(mergedItems.values());
}

async function buildReservationPayload(items, session) {
    let normalizedItems = normalizeItems(items);
    if (normalizedItems.length === 0) {
        return {
            error: 'Danh sach san pham khong hop le'
        };
    }

    let productIds = normalizedItems.map(function (item) {
        return item.product;
    });

    let [products, inventories] = await Promise.all([
        productModel.find({
            _id: { $in: productIds },
            isDeleted: false
        }).session(session),
        inventoryModel.find({
            product: { $in: productIds }
        }).session(session)
    ]);

    let productMap = new Map(products.map(function (product) {
        return [String(product._id), product];
    }));
    let inventoryMap = new Map(inventories.map(function (inventory) {
        return [String(inventory.product), inventory];
    }));

    let reservationItems = [];
    let totalAmount = 0;
    let touchedInventories = [];

    for (const item of normalizedItems) {
        let product = productMap.get(String(item.product));
        if (!product) {
            return {
                error: 'San pham khong ton tai'
            };
        }

        let inventory = inventoryMap.get(String(item.product));
        if (!inventory) {
            return {
                error: 'Khong tim thay ton kho cua san pham'
            };
        }

        let availableQuantity = inventory.stock - inventory.reserved;
        if (availableQuantity < item.quantity) {
            return {
                error: 'San pham khong du so luong de dat truoc'
            };
        }

        let price = Number(product.price || 0);
        let subtotal = price * item.quantity;
        reservationItems.push({
            product: product._id,
            quantity: item.quantity,
            price: price,
            subtotal: subtotal
        });
        totalAmount += subtotal;
        touchedInventories.push({
            inventory: inventory,
            quantity: item.quantity
        });
    }

    return {
        reservationItems: reservationItems,
        totalAmount: totalAmount,
        touchedInventories: touchedInventories,
        normalizedItems: normalizedItems
    };
}

async function reserveFromItems(userId, items, session) {
    let preparedData = await buildReservationPayload(items, session);
    if (preparedData.error) {
        throw new Error(preparedData.error);
    }

    for (const item of preparedData.touchedInventories) {
        item.inventory.reserved += item.quantity;
        await item.inventory.save({ session });
    }

    let expiredAt = new Date(Date.now() + RESERVATION_EXPIRE_MINUTES * 60 * 1000);
    let newReservation = new reservationModel({
        user: userId,
        items: preparedData.reservationItems,
        totalAmount: preparedData.totalAmount,
        status: 'actived',
        ExpiredAt: expiredAt
    });
    await newReservation.save({ session });

    return newReservation;
}

// Quet va xu ly tat ca reservation het han (lazy expiration):
// - Tim cac reservation co status=actived va ExpiredAt <= now
// - Giam inventory.reserved tuong ung tung item
// - Chuyen trang thai sang expired
async function expireReservations() {
    let overdueReservations = await reservationModel.find({
        status: 'actived',
        ExpiredAt: { $lte: new Date() }
    });

    for (const reservation of overdueReservations) {
        let session = await mongoose.startSession();
        session.startTransaction();
        try {
            for (const item of reservation.items) {
                let inventory = await inventoryModel.findOne({
                    product: item.product
                }).session(session);
                if (inventory) {
                    inventory.reserved = Math.max(0, inventory.reserved - item.quantity);
                    await inventory.save({ session });
                }
            }
            reservation.status = 'expired';
            await reservation.save({ session });
            await session.commitTransaction();
        } catch (err) {
            await session.abortTransaction();
        } finally {
            session.endSession();
        }
    }
}

router.get('/', checkLogin, async function (req, res, next) {
    try {
        await expireReservations();
        let reservations = await reservationModel.find({
            user: req.userId
        }).sort({
            createdAt: -1
        }).populate({
            path: 'items.product',
            select: 'title price images'
        });
        res.send(reservations);
    } catch (error) {
        res.status(400).send({
            message: error.message
        });
    }
});

router.get('/:id', checkLogin, async function (req, res, next) {
    try {
        await expireReservations();
        let reservation = await reservationModel.findOne({
            _id: req.params.id,
            user: req.userId
        }).populate({
            path: 'items.product',
            select: 'title price images'
        });

        if (!reservation) {
            return res.status(404).send({
                message: 'Reservation not found'
            });
        }

        res.send(reservation);
    } catch (error) {
        res.status(400).send({
            message: error.message
        });
    }
});

router.post('/reserveACart', checkLogin, async function (req, res, next) {
    await expireReservations();
    let session = await mongoose.startSession();
    session.startTransaction();

    try {
        let currentCart = await cartModel.findOne({
            user: req.userId
        }).session(session);

        if (!currentCart || currentCart.items.length === 0) {
            throw new Error('Gio hang trong');
        }

        let reservation = await reserveFromItems(req.userId, currentCart.items, session);
        currentCart.items = [];
        await currentCart.save({ session });

        await session.commitTransaction();
        session.endSession();

        reservation = await reservation.populate({
            path: 'items.product',
            select: 'title price images'
        });
        res.send(reservation);
    } catch (error) {
        await session.abortTransaction();
        session.endSession();
        res.status(400).send({
            message: error.message
        });
    }
});

router.post('/reserveItems', checkLogin, async function (req, res, next) {
    await expireReservations();
    let session = await mongoose.startSession();
    session.startTransaction();

    try {
        let requestItems = Array.isArray(req.body) ? req.body : req.body.items;
        let reservation = await reserveFromItems(req.userId, requestItems, session);

        await session.commitTransaction();
        session.endSession();

        reservation = await reservation.populate({
            path: 'items.product',
            select: 'title price images'
        });
        res.send(reservation);
    } catch (error) {
        await session.abortTransaction();
        session.endSession();
        res.status(400).send({
            message: error.message
        });
    }
});

router.post('/cancelReserve/:id', checkLogin, async function (req, res, next) {
    try {
        let reservation = await reservationModel.findOne({
            _id: req.params.id,
            user: req.userId,
            status: 'actived'
        });

        if (!reservation) {
            return res.status(404).send({
                message: 'Reservation not found or cannot be cancelled'
            });
        }

        for (const item of reservation.items) {
            let inventory = await inventoryModel.findOne({
                product: item.product
            });

            if (!inventory) {
                return res.status(404).send({
                    message: 'Khong tim thay ton kho cua san pham'
                });
            }

            inventory.reserved = Math.max(0, inventory.reserved - item.quantity);
            await inventory.save();
        }

        reservation.status = 'cancelled';
        await reservation.save();
        res.send(reservation);
    } catch (error) {
        res.status(400).send({
            message: error.message
        });
    }
});

module.exports = router;