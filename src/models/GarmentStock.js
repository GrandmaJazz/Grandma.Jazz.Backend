const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  state: { type: String, enum: ['available', 'withdrawn', 'held', 'sold'], required: true },
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
}, { timestamps: true });
module.exports = mongoose.model('GarmentStock', schema);
