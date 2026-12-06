import prisma from 'app/shared/prisma';
import {
  IDashboardStats,
  IUserOverviewQuery,
  IUserOverviewData,
  IRevenueChartQuery,
  IRevenueChartData,
  IZoneComparisonData,
  IZoneComparisonQuery,
  IWasteDistributionQuery,
  IWasteTypeData,
  IRecentAccountsQuery,
  IRecentAccount,
} from './dashboard.interface';
import { bookingStatus } from '@prisma/client';

// Get dashboard statistics (all 8 cards)
// Optional from/to select the period for the period cards (revenue, waste,
// completed rides, completion rate, active riders); the previous period is the same length right before it.
// Without them the period is "today" as before.
const getDashboardStats = async (
  range: { from?: string; to?: string } = {},
): Promise<IDashboardStats> => {
  const now = new Date();
  const rangeFrom = range.from ? new Date(range.from) : null;
  const rangeTo = range.to ? new Date(range.to) : now;
  const hasRange =
    !!rangeFrom &&
    !isNaN(rangeFrom.getTime()) &&
    !isNaN(rangeTo.getTime()) &&
    rangeFrom < rangeTo;
  const startOfToday = hasRange
    ? (rangeFrom as Date)
    : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOfPeriod = hasRange ? rangeTo : null;
  const startOfYesterday = hasRange
    ? new Date(
        startOfToday.getTime() - (rangeTo.getTime() - startOfToday.getTime()),
      )
    : new Date(startOfToday);
  if (!hasRange) startOfYesterday.setDate(startOfYesterday.getDate() - 1);
  const periodEnd = endOfPeriod ? { lt: endOfPeriod } : {};

  // Total Users
  const totalUsers = await prisma.user.count({
    where: { role: { in: ['user', 'institute'] }, isDeleted: false },
  });

  const usersYesterday = await prisma.user.count({
    where: {
      role: { in: ['user', 'institute'] },
      isDeleted: false,
      createdAt: { lt: startOfToday },
    },
  });

  // Total Riders
  const totalRiders = await prisma.user.count({
    where: { role: 'rider', riderVerified: true, isDeleted: false },
  });

  const ridersYesterday = await prisma.user.count({
    where: {
      role: 'rider',
      riderVerified: true,
      isDeleted: false,
      createdAt: { lt: startOfToday },
    },
  });

  // Total Revenue
  const revenueResult = await prisma.booking.aggregate({
    where: {
      status: bookingStatus.completed,
    },
    _sum: { price: true },
  });
  const totalRevenue = revenueResult._sum.price || 0;

  const revenueYesterday = await prisma.booking.aggregate({
    where: {
      status: bookingStatus.completed,
      completedAt: { lt: startOfToday },
    },
    _sum: { price: true },
  });
  const totalRevenueYesterday = revenueYesterday._sum.price || 0;

  // Completion Rate
  // With from/to: the KPI definition (CD-66/CD-71, kpi.service
  // `completionRate`): of the bookings created in the period, the share that
  // reached completed; the change compares the equal period before.
  // Without them: all-time, as before.
  const completionPct = async (createdAt?: { gte: Date; lt: Date }) => {
    const where = createdAt ? { createdAt } : {};
    const [all, done] = await Promise.all([
      prisma.booking.count({ where }),
      prisma.booking.count({ where: { ...where, status: bookingStatus.completed } }),
    ]);
    return all > 0 ? (done / all) * 100 : 0;
  };
  let completionRate: number;
  let completionRateYesterday: number;
  if (hasRange) {
    [completionRate, completionRateYesterday] = await Promise.all([
      completionPct({ gte: startOfToday, lt: rangeTo }),
      completionPct({ gte: startOfYesterday, lt: startOfToday }),
    ]);
  } else {
    completionRate = await completionPct();
    const totalBookingsYesterday = await prisma.booking.count({
      where: { createdAt: { lt: startOfToday } },
    });
    const completedBookingsYesterday = await prisma.booking.count({
      where: {
        status: bookingStatus.completed,
        createdAt: { lt: startOfToday },
      },
    });
    completionRateYesterday =
      totalBookingsYesterday > 0
        ? (completedBookingsYesterday / totalBookingsYesterday) * 100
        : 0;
  }

  // Today's Revenue
  const todayRevenueResult = await prisma.booking.aggregate({
    where: {
      status: bookingStatus.completed,
      completedAt: { gte: startOfToday, ...periodEnd },
    },
    _sum: { price: true },
  });
  const todayRevenue = todayRevenueResult._sum.price || 0;

  const yesterdayRevenueResult = await prisma.booking.aggregate({
    where: {
      status: bookingStatus.completed,
      completedAt: { gte: startOfYesterday, lt: startOfToday },
    },
    _sum: { price: true },
  });
  const yesterdayRevenue = yesterdayRevenueResult._sum.price || 0;

  // Today's Waste Collections
  const todayWasteResult = await prisma.booking.aggregate({
    where: {
      status: bookingStatus.completed,
      completedAt: { gte: startOfToday, ...periodEnd },
    },
    _sum: { wasteSize: true },
  });
  const todayWasteCollections = todayWasteResult._sum.wasteSize || 0;

  const yesterdayWasteResult = await prisma.booking.aggregate({
    where: {
      status: bookingStatus.completed,
      completedAt: { gte: startOfYesterday, lt: startOfToday },
    },
    _sum: { wasteSize: true },
  });
  const yesterdayWasteCollections = yesterdayWasteResult._sum.wasteSize || 0;

  // Active Riders
  // With from/to (provisional, no KPI definition in the docs): distinct
  // riders who accepted a job in the period; the growth compares the equal
  // period before. Without them: verified riders online now, as before.
  const ridersAccepting = async (acceptedAt: { gte: Date; lt: Date }) =>
    (
      await prisma.booking.findMany({
        where: { acceptedAt, riderId: { not: null } },
        select: { riderId: true },
        distinct: ['riderId'],
      })
    ).length;
  let activeRiders: number;
  let activeRidersYesterday: number;
  if (hasRange) {
    [activeRiders, activeRidersYesterday] = await Promise.all([
      ridersAccepting({ gte: startOfToday, lt: rangeTo }),
      ridersAccepting({ gte: startOfYesterday, lt: startOfToday }),
    ]);
  } else {
    activeRiders = await prisma.user.count({
      where: {
        role: 'rider',
        riderVerified: true,
        onlineStatus: 'online',
        isDeleted: false,
      },
    });
    activeRidersYesterday = await prisma.user.count({
      where: {
        role: 'rider',
        riderVerified: true,
        onlineStatus: 'online',
        isDeleted: false,
        updatedAt: { lt: startOfToday },
      },
    });
  }

  // Complete Rides Today
  const completedRidesToday = await prisma.booking.count({
    where: {
      status: bookingStatus.completed,
      completedAt: { gte: startOfToday, ...periodEnd },
    },
  });

  const completedRidesYesterday = await prisma.booking.count({
    where: {
      status: bookingStatus.completed,
      completedAt: { gte: startOfYesterday, lt: startOfToday },
    },
  });

  // Calculate growth percentages
  const calculateGrowth = (current: number, previous: number): number => {
    if (previous === 0) return current > 0 ? 100 : 0;
    return Number((((current - previous) / previous) * 100).toFixed(1));
  };

  return {
    totalUsers,
    totalRiders,
    totalRevenue: Number(totalRevenue.toFixed(2)),
    completionRate: Number(completionRate.toFixed(1)),
    todayRevenue: Number(todayRevenue.toFixed(2)),
    todayWasteCollections: Number(todayWasteCollections.toFixed(2)),
    activeRiders,
    completedRidesToday,
    stats: {
      usersGrowth: calculateGrowth(totalUsers, usersYesterday),
      ridersGrowth: calculateGrowth(totalRiders, ridersYesterday),
      revenueGrowth: calculateGrowth(totalRevenue, totalRevenueYesterday),
      completionRateChange: Number(
        (completionRate - completionRateYesterday).toFixed(1),
      ),
      todayRevenueGrowth: calculateGrowth(todayRevenue, yesterdayRevenue),
      wasteCollectionsGrowth: calculateGrowth(
        todayWasteCollections,
        yesterdayWasteCollections,
      ),
      activeRidersGrowth: calculateGrowth(activeRiders, activeRidersYesterday),
      completedRidesTodayChange: completedRidesToday - completedRidesYesterday,
    },
  };
};

// Get user overview chart data
const getUserOverview = async (
  query: IUserOverviewQuery,
): Promise<IUserOverviewData[]> => {
  const { year, userType } = query;

  // Use current year if not provided or invalid
  const targetYear =
    year && year.trim() !== '' ? year : new Date().getFullYear().toString();

  const startOfYear = new Date(`${targetYear}-01-01T00:00:00.000Z`);
  const endOfYear = new Date(`${targetYear}-12-31T23:59:59.999Z`);

  // Validate dates
  if (isNaN(startOfYear.getTime()) || isNaN(endOfYear.getTime())) {
    throw new Error('Invalid year provided');
  }

  const whereCondition: {
    isDeleted: boolean;
    createdAt: {
      gte: Date;
      lte: Date;
    };
    role?: 'user' | 'institute' | 'rider';
  } = {
    isDeleted: false,
    createdAt: {
      gte: startOfYear,
      lte: endOfYear,
    },
  };

  if (userType) {
    whereCondition.role = userType;
  }

  // Get all users created in the specified year
  const users = await prisma.user.findMany({
    where: whereCondition,
    select: {
      createdAt: true,
    },
  });

  // Group by month
  const monthCounts: { [key: string]: number } = {
    Jan: 0,
    Feb: 0,
    Mar: 0,
    Apr: 0,
    May: 0,
    Jun: 0,
    Jul: 0,
    Aug: 0,
    Sep: 0,
    Oct: 0,
    Nov: 0,
    Dec: 0,
  };

  const monthNames = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  users.forEach(user => {
    const month = monthNames[user.createdAt.getMonth()];
    monthCounts[month]++;
  });

  return Object.entries(monthCounts).map(([month, count]) => ({
    month,
    count,
  }));
};

// Get revenue chart data
const getRevenueChart = async (
  query: IRevenueChartQuery,
): Promise<IRevenueChartData[]> => {
  const { period } = query;
  const now = new Date();

  let startDate: Date;
  let labels: string[];

  if (period === 'weekly') {
    // Last 7 days
    startDate = new Date(now);
    startDate.setDate(startDate.getDate() - 6);
    labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  } else {
    // Last 12 months
    startDate = new Date(now.getFullYear(), 0, 1);
    labels = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
  }

  const bookings = await prisma.booking.findMany({
    where: {
      status: bookingStatus.completed,
      completedAt: {
        gte: startDate,
      },
    },
    select: {
      price: true,
      completedAt: true,
    },
  });

  if (period === 'weekly') {
    const dailyRevenue: { [key: number]: number } = {};
    for (let i = 0; i < 7; i++) {
      dailyRevenue[i] = 0;
    }

    bookings.forEach(booking => {
      if (booking.completedAt) {
        const daysDiff = Math.floor(
          (now.getTime() - booking.completedAt.getTime()) /
            (1000 * 60 * 60 * 24),
        );
        if (daysDiff >= 0 && daysDiff < 7) {
          const dayIndex = 6 - daysDiff;
          dailyRevenue[dayIndex] += booking.price || 0;
        }
      }
    });

    return labels.map((label, index) => ({
      label,
      value: Number((dailyRevenue[index] || 0).toFixed(2)),
    }));
  } else {
    const monthlyRevenue: { [key: number]: number } = {};
    for (let i = 0; i < 12; i++) {
      monthlyRevenue[i] = 0;
    }

    bookings.forEach(booking => {
      if (booking.completedAt) {
        const month = booking.completedAt.getMonth();
        monthlyRevenue[month] += booking.price || 0;
      }
    });

    return labels.map((label, index) => ({
      label,
      value: Number((monthlyRevenue[index] || 0).toFixed(2)),
    }));
  }
};

// Get waste type distribution
const getWasteDistribution = async (
  query: IWasteDistributionQuery,
): Promise<IWasteTypeData[]> => {
  const { period } = query;
  const now = new Date();

  let startDate: Date;

  if (period === 'weekly') {
    startDate = new Date(now);
    startDate.setDate(startDate.getDate() - 7);
  } else {
    startDate = new Date(now);
    startDate.setMonth(startDate.getMonth() - 1);
  }

  // Group bookings by waste category
  const bookings = await prisma.booking.groupBy({
    by: ['wasteCategory'],
    where: {
      status: bookingStatus.completed,
      completedAt: {
        gte: startDate,
      },
    },
    _count: {
      id: true,
    },
  });

  const total = bookings.reduce((sum, item) => sum + item._count.id, 0);

  const wasteCategoryMap: { [key: string]: string } = {
    organic: 'Organic',
    metal: 'Metal',
    plastic: 'Plastic',
    general: 'General',
    paper: 'Paper',
  };

  return bookings.map(item => ({
    name: wasteCategoryMap[item.wasteCategory] || item.wasteCategory,
    value: item._count.id,
    percentage:
      total > 0 ? Number(((item._count.id / total) * 100).toFixed(0)) : 0,
  }));
};

// Get zone comparison chart data
const getZoneComparison = async (
  query: IZoneComparisonQuery,
): Promise<IZoneComparisonData[]> => {
  const period = (query.period || 'weekly').toLowerCase() as
    | 'weekly'
    | 'monthly';

  const now = new Date();
  const startDate = new Date(now);

  if (period === 'weekly') {
    startDate.setDate(startDate.getDate() - 7);
  } else {
    startDate.setMonth(startDate.getMonth() - 1);
  }

  const zones = await prisma.zone.findMany({
    where: { isDeleted: false },
    select: {
      id: true,
      name: true,
      boundary: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  const parseMongoNumber = (value: unknown): number => {
    if (typeof value === 'number') return value;
    if (!value || typeof value !== 'object') return 0;

    const mongoValue = value as {
      $numberInt?: string;
      $numberLong?: string;
      $numberDouble?: string;
      $numberDecimal?: string;
    };

    if (mongoValue.$numberInt) return Number(mongoValue.$numberInt);
    if (mongoValue.$numberLong) return Number(mongoValue.$numberLong);
    if (mongoValue.$numberDouble) return Number(mongoValue.$numberDouble);
    if (mongoValue.$numberDecimal) return Number(mongoValue.$numberDecimal);
    return 0;
  };

  const zoneStats = await Promise.all(
    zones.map(async zone => {
      const summary = await prisma.booking.aggregateRaw({
        pipeline: [
          {
            $match: {
              status: bookingStatus.completed,
              completedAt: { $gte: startDate },
              pickupLocation: {
                $geoWithin: {
                  $geometry: zone.boundary,
                },
              },
            },
          },
          {
            $group: {
              _id: null,
              pickups: { $sum: 1 },
              revenue: { $sum: { $ifNull: ['$price', 0] } },
            },
          },
        ],
      });

      const result =
        Array.isArray(summary) && summary.length > 0 ? summary[0] : null;

      return {
        zone: zone.name,
        pickups: result ? parseMongoNumber((result as any).pickups) : 0,
        revenue: result
          ? Number(parseMongoNumber((result as any).revenue).toFixed(2))
          : 0,
      };
    }),
  );

  return zoneStats;
};

// Get recent accounts list
const getRecentAccounts = async (query: IRecentAccountsQuery) => {
  const {
    accountType,
    status,
    page: pageParam = 1,
    limit: limitParam = 5,
  } = query;

  const page =
    typeof pageParam === 'string' ? parseInt(pageParam, 10) : pageParam;
  const limit =
    typeof limitParam === 'string' ? parseInt(limitParam, 10) : limitParam;
  const skip = (page - 1) * limit;

  const whereConditions: any = {
    isDeleted: false,
  };

  if (accountType) {
    whereConditions.role = accountType.toLowerCase();
  } else {
    whereConditions.role = { in: ['user', 'institute', 'rider'] };
  }

  if (status) {
    whereConditions.status = status === 'Active' ? 'active' : 'blocked';
  }

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where: whereConditions,
      select: {
        id: true,
        name: true,
        email: true,
        phoneNumber: true,
        role: true,
        status: true,
        location: true,
        locationName: true,
        createdAt: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
      skip,
      take: limit,
    }),
    prisma.user.count({ where: whereConditions }),
  ]);

  const accounts: IRecentAccount[] = users.map(user => ({
    id: user.id,
    name: user.name,
    email: user.email,
    phoneNumber: user.phoneNumber || 'N/A',
    type: user.role as 'user' | 'institute' | 'rider',
    registrationDate: user.createdAt,
    status: user.status === 'active' ? 'Active' : 'Inactive',
    location: user.location,
    locationName: user.locationName,
  }));

  return {
    data: accounts,
    meta: {
      total,
      page,
      limit,
      totalPage: Math.ceil(total / limit),
    },
  };
};

export const dashboardServices = {
  getDashboardStats,
  getUserOverview,
  getRevenueChart,
  getZoneComparison,
  getWasteDistribution,
  getRecentAccounts,
};
