const toPrisma = ({ page, limit }) => ({
  skip: (page - 1) * limit,
  take: limit,
});

const buildMeta = ({ page, limit }, total) => ({
  page,
  limit,
  total,
  totalPages: Math.ceil(total / limit),
});

module.exports = { toPrisma, buildMeta };
