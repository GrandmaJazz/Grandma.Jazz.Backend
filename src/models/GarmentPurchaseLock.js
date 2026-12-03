const mongoose = require('mongoose');

// The built-in unique _id is the edition slug. Never TTL these documents:
// an elapsed window alone does not prove a Stripe session cannot be paid.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
  state: { type: String, enum: ['held', 'sold'], default: 'held', required: true },
  sessionId: String,
  paidAt: Date,
}, { timestamps: true });

module.exports = mongoose.model('GarmentPurchaseLock', schema);
